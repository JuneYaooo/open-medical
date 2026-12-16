import { isCalendarDate } from "../../../shared/calendar-date.mjs";
import { messageProvenance } from "../../../shared/message-provenance.mjs";
import { providerConfigured } from "../../../server/core/provider-status.mjs";
import { randomUUID, createHash } from "node:crypto";
import { AppError, check, identifier, string } from "../../../server/errors.mjs";
import { sqliteTransaction } from "../../../server/sqlite-transaction.mjs";
import { normalizeQuestionnaire } from "./surveys.mjs";
import { PREVISIT_KIND, previsitDueAt, previsitQuestionnaire } from "./previsit.mjs";
import {
  composeDigest,
  selectDigestMessages,
  markDigestProcessed,
} from "../../../server/patients.mjs";

// Durable per-patient follow-up queue. Same semantics as MedicalScheduler:
// synchronous claim on the single database owner, missed intervals advance,
// failed occurrences pause instead of replaying an uncertain request.
const CONTACT_SOURCES = Object.freeze({ manual: "医生主动登记的联系", campaign: "随访计划自动收集", chat: "聊天随访归档", survey: "随访问卷自动回收" });

export class FollowUpManager {
  constructor(
    store,
    runtime,
    { now = () => Date.now(), pollMs = 1000, autoStart = true } = {},
  ) {
    Object.assign(this, { store, runtime, now, pollMs, autoStart });
    // followup_applications/followup_creation_requests are created by the
    // plugin migrations before setup; the constructor only owns runtime state.
    this.inFlight = new Set();
    this.stopped = false;
    for (const row of store.db
      .prepare("SELECT id, data FROM follow_ups WHERE status='running'")
      .all()) {
      const job = JSON.parse(row.data);
      job.status = "paused";
      job.lastError = "服务重启，随访执行已中断；请核对结果后手动恢复";
      job.history.push({
        status: "interrupted",
        time: new Date(now()).toISOString(),
        runId: job.activeRunId || null,
      });
      job.activeRunId = null;
      this.save(job);
    }
  }
  save(job) {
    job.revision++;
    job.history = job.history.slice(-50);
    this.store.db
      .prepare("UPDATE follow_ups SET status=?,next_due=?,data=? WHERE id=?")
      .run(job.status, job.nextDue, JSON.stringify(job), job.id);
  }
  row(id) {
    identifier(id);
    const row = this.store.db
      .prepare("SELECT data FROM follow_ups WHERE id=?")
      .get(id);
    check(row, "NOT_FOUND", "随访计划不存在", 404);
    return JSON.parse(row.data);
  }
  patientRow(patientId) {
    const row = this.store.db
      .prepare("SELECT data FROM patients WHERE id=?")
      .get(patientId);
    check(row, "NOT_FOUND", "患者不存在", 404);
    return JSON.parse(row.data);
  }
  list(patientId) {
    this.patientRow(patientId);
    return this.store.db
      .prepare(
        "SELECT data FROM follow_ups WHERE patient_id=? ORDER BY next_due",
      )
      .all(patientId)
      .map((r) => JSON.parse(r.data));
  }
  create(patientId, input) {
    return sqliteTransaction(this.store.db, () => {
      const patient = this.patientRow(patientId);
      check(input && typeof input === "object" && !Array.isArray(input), "INVALID_INPUT", "随访计划参数无效");
      const requestId = input.requestId === undefined ? null : identifier(input.requestId);
      let source;
      if (input.source !== undefined) {
        check(input.source && input.source.kind === "treatment-review" && isCalendarDate(input.source.reviewDate), "INVALID_INPUT", "复评来源须包含有效的复评日期");
        source = { kind: "treatment-review", reviewDate: input.source.reviewDate };
        check(input.once === true, "INVALID_INPUT", "按复评日期安排的随访须为单次提醒");
      }
      const fingerprint = createHash("sha256").update(JSON.stringify({
        name: input.name, once: input.once === true, intervalDays: input.once === true ? null : input.intervalDays,
        firstDueAt: input.firstDueAt, checklist: input.checklist || [], questionnaire: input.questionnaire || null,
        externalConsent: input.externalConsent === true,
        ...(source ? { source } : {}),
      })).digest("hex");
      if (requestId) {
        const previous = this.store.db.prepare("SELECT * FROM followup_creation_requests WHERE request_id=?").get(requestId);
        if (previous) {
          check(previous.patient_id === patientId && previous.fingerprint === fingerprint, "REQUEST_CONFLICT", "本次随访已保存且提交内容不同，请先核对已有计划；如需另建，请放弃本次重试后重新新建", 409);
          const row = this.store.db.prepare("SELECT data FROM follow_ups WHERE id=? AND patient_id=?").get(previous.job_id, patientId);
          check(row, "REQUEST_CONFLICT", "本次随访曾保存，但已被删除。请核对后另建计划", 409);
          return { ...JSON.parse(row.data), replayed: true };
        }
      }
      let existing;
      if (source) {
        check(!patient.archived, "PATIENT_ARCHIVED", "已归档患者不能新建随访计划", 409);
        check(patient.treatmentPlan?.reviewDate === source.reviewDate, "REVIEW_DATE_CHANGED", "患者复评日期已变化，请关闭表单并核对已保存的治疗方案", 409);
        existing = this.store.db.prepare("SELECT data FROM follow_ups WHERE patient_id=? AND json_extract(data,'$.source.kind')='treatment-review' AND json_extract(data,'$.source.reviewDate')=? ORDER BY rowid LIMIT 1").get(patientId, source.reviewDate);
      }
      const job = existing ? { ...JSON.parse(existing.data), reused: true } : this.createNew(patientId, { ...input, ...(source ? { source } : {}) });
      if (requestId) this.store.db.prepare("INSERT INTO followup_creation_requests VALUES (?,?,?,?)").run(requestId, patientId, fingerprint, job.id);
      return job;
    });
  }
  // One pre-visit questionnaire per booked appointment, due the day before.
  // Re-requesting for the same appointment returns the existing job.
  schedulePrevisit(patientId, { appointmentId, extraQuestions = [] } = {}) {
    identifier(patientId);
    identifier(appointmentId);
    return sqliteTransaction(this.store.db, () => {
      const appointment = this.store.db.prepare("SELECT date, status FROM appointments WHERE id=? AND patient_id=?").get(appointmentId, patientId);
      check(appointment, "NOT_FOUND", "预约不存在", 404);
      check(appointment.status === "scheduled", "INVALID_INPUT", "只有待到的复诊可以安排诊前问卷", 409);
      const existing = this.store.db.prepare("SELECT data FROM follow_ups WHERE patient_id=? AND json_extract(data,'$.source.kind')=? AND json_extract(data,'$.source.appointmentId')=? LIMIT 1").get(patientId, PREVISIT_KIND, appointmentId);
      if (existing) return { ...JSON.parse(existing.data), reused: true };
      return this.createNew(patientId, {
        name: `诊前问卷 · ${appointment.date} 复诊`,
        once: true,
        firstDueAt: new Date(previsitDueAt(appointment.date, this.now())).toISOString(),
        checklist: ["发出诊前问卷", "接诊前查看患者回复"],
        questionnaire: previsitQuestionnaire(extraQuestions),
        source: { kind: PREVISIT_KIND, appointmentId, visitDate: appointment.date },
      });
    });
  }
  createNew(patientId, input) {
    const patient = this.patientRow(patientId);
    check(
      !patient.archived,
      "PATIENT_ARCHIVED",
      "已归档患者不能新建随访计划",
      409,
    );
    check(
      input && typeof input === "object" && !Array.isArray(input),
      "INVALID_INPUT",
      "随访计划参数无效",
    );
    check(
      this.list(patientId).filter((job) => ["active", "running", "paused"].includes(job.status)).length < 20,
      "SCHEDULE_LIMIT",
      "每位患者最多同时保留 20 个进行中随访计划，已结束记录不占名额",
      422,
    );
    const firstDueAt = Date.parse(input.firstDueAt);
    check(
      Number.isFinite(firstDueAt) &&
        firstDueAt > this.now() &&
        firstDueAt <= this.now() + 366 * 86400000,
      "INVALID_INPUT",
      "首次随访时间须在未来一年以内",
    );
    const once = input.once === true;
    let intervalDays = null;
    if (!once) {
      intervalDays = input.intervalDays;
      check(
        Number.isInteger(intervalDays) &&
          intervalDays >= 1 &&
          intervalDays <= 3650,
        "INVALID_INPUT",
        "随访间隔须为 1–3650 天",
      );
    }
    const checklist = (input.checklist || []).map((item) =>
      string(item, "随访条目", 500),
    );
    check(
      checklist.length <= 20 && new Set(checklist).size === checklist.length,
      "INVALID_INPUT",
      "随访条目须为最多 20 条且不重复",
    );
    const questionnaire = input.questionnaire
      ? normalizeQuestionnaire(input.questionnaire)
      : null;
    const job = {
      id: randomUUID(),
      patientId,
      sessionId: patient.sessionId,
      name: string(input.name, "随访名称", 100),
      intervalDays,
      once,
      ...(input.source ? { source: input.source } : {}),
      checklist,
      questionnaire,
      externalConsent: input.externalConsent === true,
      nextDue: firstDueAt,
      status: "active",
      revision: 0,
      createdAt: new Date(this.now()).toISOString(),
      history: [],
      lastError: null,
      activeRunId: null,
    };
    this.store.db
      .prepare("INSERT INTO follow_ups VALUES (?,?,?,?,?)")
      .run(job.id, patientId, job.status, job.nextDue, JSON.stringify(job));
    this.store.audit(patient.sessionId, "followup.created", {
      followUpId: job.id,
      once,
      externalConsent: job.externalConsent,
    });
    return job;
  }
  // ---- plan templates (followup_plans) ----
  planRow(id) {
    identifier(id);
    this.listPlans(); // seeds built-in templates on first use
    const row = this.store.db
      .prepare("SELECT data FROM followup_plans WHERE id=?")
      .get(id);
    check(row, "NOT_FOUND", "随访模板不存在", 404);
    return JSON.parse(row.data);
  }
  listPlans() {
    if (!this.store.db.prepare("SELECT id FROM followup_plans LIMIT 1").get())
      for (const plan of BUILTIN_PLANS)
        this.store.db
          .prepare("INSERT INTO followup_plans VALUES (?,?)")
          .run(plan.id, JSON.stringify(plan));
    return this.store.db
      .prepare("SELECT data FROM followup_plans")
      .all()
      .map((row) => JSON.parse(row.data))
      .sort((a, b) => a.createdAt - b.createdAt);
  }
  createPlan(input) {
    check(
      input && typeof input === "object" && !Array.isArray(input),
      "INVALID_INPUT",
      "模板参数无效",
    );
    const nodes = structuredClone(input.nodes || []);
    check(
      Array.isArray(nodes) && nodes.length >= 1 && nodes.length <= 12,
      "INVALID_INPUT",
      "模板须包含 1–12 个随访节点",
    );
    const plan = {
      id: randomUUID(),
      builtin: false,
      name: string(input.name, "模板名称", 100),
      disease: input.disease ? string(input.disease, "适用病种", 120) : "",
      nodes: nodes.map((node) => {
        check(
          node && Number.isInteger(node.offsetDays) && node.offsetDays >= 0,
          "INVALID_INPUT",
          "节点 offsetDays 须为非负整数",
        );
        const items = (node.items || []).map((item) =>
          string(item, "随访条目", 500),
        );
        check(items.length <= 10, "INVALID_INPUT", "每节点最多 10 条条目");
        return {
          offsetDays: node.offsetDays,
          title: string(node.title, "节点标题", 100),
          items,
          questionnaire: node.questionnaire ? normalizeQuestionnaire(node.questionnaire) : null,
        };
      }),
      createdAt: this.now(),
    };
    if (input.source) plan.source = { kind: string(input.source.kind, "模板来源", 40), id: string(input.source.id, "来源编号", 80), version: input.source.version ? string(input.source.version, "来源版本", 20) : "" };
    this.store.db
      .prepare("INSERT INTO followup_plans VALUES (?,?)")
      .run(plan.id, JSON.stringify(plan));
    return plan;
  }
  // Install or update a template under a fixed id (care packs). Same
  // validation as createPlan; an existing row with that id is replaced.
  installPlan(id, input) {
    identifier(id);
    this.listPlans();
    const plan = this.createPlan(input);
    const existing = this.store.db.prepare("SELECT data FROM followup_plans WHERE id=?").get(id);
    const createdAt = existing ? JSON.parse(existing.data).createdAt : plan.createdAt;
    const row = { ...plan, id, createdAt };
    this.store.db.prepare("DELETE FROM followup_plans WHERE id=? OR id=?").run(id, plan.id);
    this.store.db.prepare("INSERT INTO followup_plans VALUES (?,?)").run(id, JSON.stringify(row));
    return row;
  }
  removePlan(id) {
    const plan = this.planRow(id);
    check(!plan.builtin, "PLAN_BUILTIN", "内置模板不能删除", 409);
    this.store.db.prepare("DELETE FROM followup_plans WHERE id=?").run(id);
    return { ok: true };
  }
  // Enroll a patient into a plan template: each node becomes a one-shot
  // follow-up job at start + offsetDays. Overdue nodes are clamped to now
  // so they surface as due instead of silently firing in the past.
  applyTemplate(patientId, { planId, startDate, externalConsent, nodes: overrides, requestId } = {}) {
    return sqliteTransaction(this.store.db,()=>{
    const fingerprint=createHash('sha256').update(JSON.stringify({patientId,planId,startDate,externalConsent:externalConsent===true,nodes:overrides||null})).digest('hex');
    if(requestId){identifier(requestId);const previous=this.store.db.prepare('SELECT * FROM followup_applications WHERE request_id=?').get(requestId);if(previous){check(previous.patient_id===patientId&&previous.fingerprint===fingerprint,'REQUEST_CONFLICT','本次计划已保存，修改后请重新应用',409);return JSON.parse(previous.jobs);}}
    const plan = this.planRow(planId);
    const nodes=overrides===undefined?plan.nodes:overrides;
    check(Array.isArray(nodes)&&nodes.length>=1&&nodes.length<=12,'INVALID_INPUT','请保留 1–12 个随访节点');
    const validated=nodes.map(node=>{
      check(node&&Number.isInteger(node.offsetDays)&&node.offsetDays>=0&&node.offsetDays<=3650,'INVALID_INPUT','节点天数须为 0–3650 的整数');
      check(Array.isArray(node.items)&&node.items.length<=10,'INVALID_INPUT','每节点最多 10 条随访内容');
      return {offsetDays:node.offsetDays,title:string(node.title,'节点标题',100),items:node.items.map(item=>string(item,'随访内容',500)),questionnaire:node.questionnaire?normalizeQuestionnaire(node.questionnaire):null};
    });
    const patient = this.patientRow(patientId);
    check(
      !patient.archived,
      "PATIENT_ARCHIVED",
      "已归档患者不能应用随访模板",
      409,
    );
    const text = string(startDate, "开始日期", 10);
    check(
      /^\d{4}-\d{2}-\d{2}$/.test(text) && Number.isFinite(Date.parse(text)) && new Date(text).toISOString().slice(0,10)===text,
      "INVALID_INPUT",
      "开始日期须为 YYYY-MM-DD",
    );
    let start = new Date(`${text}T09:00:00`).getTime();
    check(
      start >= this.now() - 86400000 && start <= this.now() + 366 * 86400000,
      "INVALID_INPUT",
      "开始日期须在昨天到未来一年之间",
    );
    const active=this.list(patientId).filter(job=>job.status!=='completed').length;
    check(active+validated.length<=20,'SCHEDULE_LIMIT','该患者未完成计划最多 20 项，请先整理已有计划',409);
    const jobs = [];
    for (const node of validated) {
      const localDue=new Date(start);localDue.setDate(localDue.getDate()+node.offsetDays);
      let nextDue = localDue.getTime();
      if (nextDue <= this.now()) nextDue = this.now() + 60000;
      const job = {
        id: randomUUID(),
        patientId,
        sessionId: patient.sessionId,
        name: `${plan.name} · ${node.title}`,
        intervalDays: null,
        once: true,
        checklist: node.items,
        questionnaire: node.questionnaire || null,
        externalConsent: externalConsent === true,
        nextDue,
        status: "active",
        revision: 0,
        createdAt: new Date(this.now()).toISOString(),
        history: [],
        lastError: null,
        activeRunId: null,
        templateId:planId,
        templateCustomized:overrides!==undefined,
        timezone:Intl.DateTimeFormat().resolvedOptions().timeZone,
      };
      this.store.db
        .prepare("INSERT INTO follow_ups VALUES (?,?,?,?,?)")
        .run(job.id, patientId, job.status, job.nextDue, JSON.stringify(job));
      jobs.push(job);
    }
    this.store.audit(patient.sessionId, "followup.template_applied", {
      planId,
      jobs: jobs.length,
    });
    if(requestId)this.store.db.prepare('INSERT INTO followup_applications VALUES(?,?,?,?)').run(requestId,patientId,fingerprint,JSON.stringify(jobs));
    return jobs;
    });
  }
  // Cross-patient schedule overview for the follow-up management view.
  overviewPage({ limit = 200, offset = 0 } = {}) {
    const jobs = this.overview({ limit, offset });
    const total = this.store.db.prepare("SELECT COUNT(*) AS n FROM follow_ups WHERE status IN ('active','running','paused')").get().n;
    return { jobs, total, offset, limit, hasMore: offset + jobs.length < total };
  }

  // Panel-level numbers for the follow-up page: who is being followed, which
  // fired reminders still have no contact result, and how many of the last
  // `days` days' reminders got one. Archived patients and manual contact notes
  // are left out; snoozed reminders count from their new due time.
  stats({ days = 90, overdueDays = 7 } = {}) {
    check(Number.isInteger(days) && days >= 1 && days <= 365 && Number.isInteger(overdueDays) && overdueDays >= 1 && overdueDays <= 90, "INVALID_INPUT", "统计天数无效");
    const DAY = 86400000, now = this.now(), since = now - days * DAY;
    const live = "(p.id IS NOT NULL AND COALESCE(json_extract(p.data,'$.archived'),0) IN (0,'false'))";
    const db = this.store.db;
    const patients = db.prepare(`SELECT COUNT(DISTINCT f.patient_id) n FROM follow_ups f LEFT JOIN patients p ON p.id=f.patient_id WHERE f.status IN ('active','running') AND ${live}`).get().n;
    const pendingRows = db.prepare(`SELECT r.due_at FROM reminders r LEFT JOIN patients p ON p.id=r.patient_id WHERE r.status='pending' AND r.kind<>'manual-contact' AND r.due_at<=? AND ${live}`).all(now);
    const pending = pendingRows.length;
    const overdue = pendingRows.filter((row) => row.due_at <= now - overdueDays * DAY).length;
    const outcomes = { completed: 0, unreachable: 0, declined: 0 };
    let recorded = 0;
    for (const row of db.prepare(`SELECT json_extract(r.data,'$.outcome.status') status FROM reminders r LEFT JOIN patients p ON p.id=r.patient_id WHERE r.status='done' AND r.kind<>'manual-contact' AND r.due_at>? AND r.due_at<=? AND ${live}`).all(since, now)) {
      recorded += 1;
      if (row.status in outcomes) outcomes[row.status] += 1;
    }
    const fired = recorded + pendingRows.filter((row) => row.due_at > since).length;
    return { days, overdueDays, patients, pending, overdue, window: { fired, recorded, ...outcomes, recordRate: fired ? recorded / fired : null } };
  }
  overview({ limit = 200, offset = 0 } = {}) {
    check(
      Number.isInteger(limit) && limit > 0 && limit <= 500 && Number.isSafeInteger(offset) && offset >= 0,
      "INVALID_INPUT",
      "分页参数无效",
    );
    return this.store.db
      .prepare(
        `SELECT f.data AS job, p.data AS patient FROM follow_ups f
         LEFT JOIN patients p ON p.id=f.patient_id
         WHERE f.status IN ('active','running','paused')
         ORDER BY f.next_due ASC, f.id ASC LIMIT ? OFFSET ?`,
      )
      .all(limit, offset)
      .map((row) => {
        const job = JSON.parse(row.job);
        const patient = row.patient ? JSON.parse(row.patient) : null;
        return {
          id: job.id,
          patientId: job.patientId,
          patientName: patient?.name || "已删除",
          name: job.name,
          once: job.once === true,
          intervalDays: job.intervalDays,
          checklist: job.checklist,
          hasSurvey: Boolean(job.questionnaire),
          status: job.status,
          nextDue: job.nextDue,
          revision: job.revision,
          ...(job.source ? { source: job.source } : {}),
        };
      });
  }
  update(id, { revision, status, name, intervalDays, firstDueAt, checklist }) {
    const job = this.row(id);
    check(
      job.revision === revision,
      "REVISION_CONFLICT",
      "随访计划已变化，请刷新",
      409,
    );
    // 字段编辑（可选传入；暂停/恢复仍走 status）。
    if (name !== undefined) job.name = string(name, "随访名称", 100);
    if (firstDueAt !== undefined) {
      const due = Date.parse(firstDueAt);
      check(
        Number.isFinite(due) && due > this.now(),
        "INVALID_INPUT",
        "随访时间须为未来时间",
      );
      job.nextDue = due;
    }
    if (intervalDays !== undefined) {
      check(
        Number.isInteger(intervalDays) &&
          intervalDays >= 1 &&
          intervalDays <= 3650,
        "INVALID_INPUT",
        "随访间隔须为 1–3650 天",
      );
      job.intervalDays = intervalDays;
    }
    if (checklist !== undefined) {
      const items = (checklist || []).map((item) =>
        string(item, "随访条目", 500),
      );
      check(
        items.length <= 20 && new Set(items).size === items.length,
        "INVALID_INPUT",
        "随访条目须为最多 20 条且不重复",
      );
      job.checklist = items;
    }
    if (status === undefined) {
      this.save(job);
      this.store.audit(job.sessionId, "followup.edited", { followUpId: id });
      return job;
    }
    check(
      ["active", "paused"].includes(status),
      "INVALID_INPUT",
      "仅支持恢复或暂停随访计划",
    );
    check(job.status !== "running", "RUN_ACTIVE", "请先停止当前随访执行", 409);
    check(
      !(job.once && job.status === "completed"),
      "PLAN_COMPLETED",
      "单次随访已完成，无需恢复",
      409,
    );
    if (status === "active") {
      const patient = this.patientRow(job.patientId);
      check(
        !patient.archived,
        "PATIENT_ARCHIVED",
        "已归档患者不能恢复随访计划",
        409,
      );
      if (job.lastError && job.nextDue <= this.now())
        job.nextDue = this.now() + Math.max(60000, job.intervalDays * 86400000);
      job.lastError = null;
    }
    job.status = status;
    this.save(job);
    this.store.audit(job.sessionId, `followup.${status}`, { followUpId: id });
    return job;
  }
  remove(id, revision) {
    const job = this.row(id);
    check(
      job.revision === revision,
      "REVISION_CONFLICT",
      "随访计划已变化，请刷新",
      409,
    );
    check(job.status !== "running", "RUN_ACTIVE", "请先停止随访执行", 409);
    this.store.db.prepare("DELETE FROM follow_ups WHERE id=?").run(id);
    this.store.audit(job.sessionId, "followup.deleted", { followUpId: id });
  }
  // 微信随访在应用内核验发送、医生确认归档后直接完成一次性任务(不经 agent 执行通道)。
  completeByChat(id) {
    const job = this.row(id);
    check(job.status !== "running", "RUN_ACTIVE", "请先停止当前随访执行", 409);
    check(job.once === true, "INVALID_INPUT", "周期随访不支持直接完成，等下一个间隔", 409);
    job.status = "completed";
    this.save(job);
    this.store.audit(job.sessionId, "followup.completed", { followUpId: id, via: "wechat" });
    return job;
  }
  start() {
    // A plugin lifecycle may stop and later restart the same instance (for
    // example when the doctor re-enables it), so starting clears the stop flag.
    this.stopped = false;
    if (!this.autoStart || this.timer) return;
    this.timer = setInterval(() => this.tick().catch(() => {}), this.pollMs);
    this.timer.unref();
  }
  stop() {
    this.stopped = true;
    clearInterval(this.timer);
    this.timer = null;
  }
  async drain() {
    await Promise.allSettled([...this.inFlight]);
  }
  async tick() {
    if (this.stopped) return;
    const due = this.store.db
      .prepare(
        "SELECT id FROM follow_ups WHERE status='active' AND next_due<=? ORDER BY next_due LIMIT 10",
      )
      .all(this.now());
    const started = [];
    for (const { id } of due) {
      if (this.stopped) break;
      const job = this.getForClaim(id);
      if (!job) continue;
      job.status = "running";
      this.save(job);
      const promise = this.execute(job);
      this.inFlight.add(promise);
      promise.finally(() => this.inFlight.delete(promise)).catch(() => {});
      started.push(promise);
    }
    await Promise.allSettled(started);
  }
  getForClaim(id) {
    const row = this.store.db
      .prepare("SELECT data FROM follow_ups WHERE id=?")
      .get(id);
    if (!row) return null;
    const job = JSON.parse(row.data);
    if (job.status !== "active") return null;
    const patient = this.patientRow(job.patientId);
    if (patient.archived) return null;
    // One execution at a time per workspace, mirroring session run locking.
    if (this.runtime.active.has(job.sessionId)) return null;
    return job;
  }
  pendingMessages(patient, limit = 50) {
    return this.store.db
      .prepare(
        "SELECT id, direction, channel, time, data FROM patient_messages WHERE patient_id=? AND processed=0 ORDER BY time ASC, id ASC LIMIT ?",
      )
      .all(patient.id, limit)
      .map((row) => ({
        id: row.id,
        direction: row.direction,
        channel: row.channel,
        time: row.time,
        text: JSON.parse(row.data).text,
        ...messageProvenance(JSON.parse(row.data), row.direction),
      }));
  }
  createReminder(patient, followUp, detail) {
    // A recurring plan whose previous reminder is still unrecorded keeps one
    // pending reminder: refresh it (detail, due time, checklist) instead of
    // stacking another row the doctor would have to close one by one.
    const open = this.store.db
      .prepare("SELECT id, data FROM reminders WHERE status='pending' AND kind='followup' AND patient_id=? AND json_extract(data,'$.followUpId')=? ORDER BY due_at DESC, rowid DESC LIMIT 1")
      .get(patient.id, followUp.id);
    if (open) {
      const previous = JSON.parse(open.data);
      if (!previous.outcome) {
        const missed = (previous.missedOccurrences || 0) + 1;
        const reminder = {
          ...previous,
          title: `随访：${followUp.name}`,
          detail: `${detail}（之前 ${missed} 次到期尚未登记，已合并为这一条）`,
          checklist: followUp.checklist,
          missedOccurrences: missed,
          reused: true,
        };
        const { reused: _reused, ...stored } = reminder;
        this.store.db
          .prepare("UPDATE reminders SET due_at=?, data=? WHERE id=?")
          .run(this.now(), JSON.stringify(stored), open.id);
        return reminder;
      }
    }
    const reminder = {
      id: randomUUID(),
      patientId: patient.id,
      followUpId: followUp.id,
      title: `随访：${followUp.name}`,
      detail,
      checklist: followUp.checklist,
      sessionId: patient.sessionId,
    };
    this.store.db
      .prepare("INSERT INTO reminders VALUES (?,?,?,?,?,?)")
      .run(
        reminder.id,
        patient.id,
        "followup",
        this.now(),
        "pending",
        JSON.stringify(reminder),
      );
    return reminder;
  }
  async execute(job) {
    let result;
    try {
      const patient = this.patientRow(job.patientId);
      // Keep the composed message inside the runtime's 20000-char budget;
      // anything left over stays unprocessed for the next occurrence.
      const messages = selectDigestMessages(this.pendingMessages(patient));
      const reminder = this.createReminder(
        patient,
        job,
        job.questionnaire
          ? "按计划到期，随访问卷待下发"
          : messages.length
            ? `有 ${messages.length} 条未处理消息`
            : "按计划到期的常规随访",
      );
      // A merged reminder already carries its survey unless none was made yet.
      if (job.questionnaire && this.surveys && !(reminder.reused && this.store.db
        .prepare("SELECT 1 FROM followup_surveys WHERE json_extract(data,'$.reminderId')=? LIMIT 1")
        .get(reminder.id)))
        this.surveys.createForReminder(patient, job, reminder);
      result = { status: "completed", digest: false, reminderId: reminder.id };
      if (messages.length) {
        if (
          !job.externalConsent ||
          !providerConfigured(this.runtime.provider)
        ) {
          result.digestSkipped = !job.externalConsent
            ? "未授权自动外发"
            : "未配置模型";
        } else {
          const requestId = `followup_${job.id}_${job.nextDue}`;
          const handle = this.runtime.prepare(job.sessionId, {
            message: composeDigest(messages, patient.name),
            mode: "model",
            externalConsent: true,
            fileIds: [],
            requestId,
            isolatedContext: true,
          });
          job.activeRunId = handle.run.id;
          this.save(job);
          const run = await this.runtime.execute(handle);
          result.runId = run.runId;
          if (run.status === "completed") {
            markDigestProcessed(
              this.store,
              patient.id,
              run.runId,
              messages.map((message) => message.id),
            );
            result.digest = true;
          } else {
            result = {
              status: "failed",
              error: run.error || "消息摘要执行失败",
              runId: run.runId,
            };
          }
        }
      }
    } catch (error) {
      result = {
        status: "failed",
        error: error instanceof AppError ? error.message : "随访执行失败",
        runId: job.activeRunId,
      };
    }
    job.history.push({
      status: result.status,
      digest: Boolean(result.digest),
      digestSkipped: result.digestSkipped,
      error: result.error,
      runId: result.runId,
      scheduledAt: job.nextDue,
      time: new Date(this.now()).toISOString(),
    });
    job.activeRunId = null;
    job.lastError = result.error || null;
    if (result.status !== "completed") job.status = "paused";
    else if (job.once) job.status = "completed";
    else {
      const interval = job.intervalDays * 86400000;
      job.nextDue +=
        (Math.floor(Math.max(0, this.now() - job.nextDue) / interval) + 1) *
        interval;
      job.status = "active";
    }
    this.save(job);
    this.store.audit(job.sessionId, "followup.executed", {
      followUpId: job.id,
      status: result.status,
      digest: Boolean(result.digest),
    });
    return result;
  }
  reminderFilter({patientId,status="pending",query="",outcome=""}) {
    check(["pending","done"].includes(status),"INVALID_INPUT","提醒状态无效");
    check(typeof query === "string" && query.length<=100,"INVALID_INPUT","搜索词过长");
    check(!outcome || ["completed","unreachable","declined"].includes(outcome),"INVALID_INPUT","联系结果筛选无效");
    const clauses=["r.status=?"],args=[status];
    if(patientId){clauses.push("r.patient_id=?");args.push(patientId);}
    if(query.trim()){clauses.push("instr(lower(COALESCE(json_extract(p.data,'$.name'),'') || ' ' || COALESCE(json_extract(r.data,'$.title'),'')),lower(?))>0");args.push(query.trim());}
    if(outcome){clauses.push("json_extract(r.data,'$.outcome.status')=?");args.push(outcome);}
    return {where:'WHERE '+clauses.join(' AND '),args};
  }
  reminderPage({ patientId, status = "pending", limit = 100, offset = 0, query="", outcome="" } = {}) {
    const reminders = this.reminders({ patientId, status, limit, offset, query, outcome });
    const counts = { pending: 0, done: 0 };
    for (const row of this.store.db.prepare(`SELECT status,COUNT(*) n FROM reminders ${patientId ? "WHERE patient_id=?" : ""} GROUP BY status`).all(...(patientId ? [patientId] : []))) counts[row.status] = row.n;
    const {where,args}=this.reminderFilter({patientId,status,query,outcome});
    const total=this.store.db.prepare(`SELECT COUNT(*) n FROM reminders r LEFT JOIN patients p ON p.id=r.patient_id ${where}`).get(...args).n;
    return { reminders, counts, total, offset, limit, hasMore: offset + reminders.length < total };
  }
  reminders({ patientId, status = "pending", limit = 100, offset = 0, query="", outcome="" } = {}) {
    check(
      ["pending", "done"].includes(status),
      "INVALID_INPUT",
      "提醒状态无效",
    );
    check(
      Number.isSafeInteger(limit) && limit > 0 && limit <= 500 && Number.isSafeInteger(offset) && offset >= 0,
      "INVALID_INPUT",
      "提醒分页参数无效",
    );
    const filter=this.reminderFilter({patientId,status,query,outcome});
    const where=filter.where,args=[...filter.args,limit,offset];
    const order = status === "done" ? "COALESCE(unixepoch(json_extract(r.data,'$.outcome.recordedAt')) * 1000,r.due_at) DESC, r.id DESC" : "r.due_at ASC, r.id ASC";
    return this.store.db
      .prepare(
        `SELECT r.id, r.patient_id, r.kind, r.due_at, r.status, r.data, p.data AS patient
         FROM reminders r LEFT JOIN patients p ON p.id=r.patient_id
         ${where} ORDER BY ${order} LIMIT ? OFFSET ?`,
      )
      .all(...args)
      .map((row) => {
        const patient = row.patient ? JSON.parse(row.patient) : null;
        return {
          id: row.id,
          patientId: row.patient_id,
          patientName: patient?.name || "已删除",
          kind: row.kind,
          dueAt: row.due_at,
          status: row.status,
          ...JSON.parse(row.data),
        };
      });
  }
  ackReminder(id) {
    identifier(id);
    const row = this.store.db
      .prepare("SELECT id, data FROM reminders WHERE id=?")
      .get(id);
    check(row, "NOT_FOUND", "提醒不存在", 404);
    // Legacy close without an outcome. Kept for API compatibility, but it is
    // marked on the record and audited, and archived charts stay read-only.
    const reminder = JSON.parse(row.data);
    if (reminder.patientId) check(!this.patientRow(reminder.patientId).archived, "PATIENT_ARCHIVED", "请先恢复患者档案", 409);
    if (!reminder.outcome) reminder.closedWithoutOutcome = { at: new Date(this.now()).toISOString() };
    this.store.db
      .prepare("UPDATE reminders SET status='done', data=? WHERE id=?")
      .run(JSON.stringify(reminder), id);
    this.store.audit(reminder.sessionId || null, "followup.reminder.acknowledged", { reminderId: id, withoutOutcome: !reminder.outcome });
    return { ok: true };
  }
  // 推迟：把未登记的随访提醒挪到 N 天后再进今日待办，不改随访计划本身。
  snoozeReminder(id, input = {}) {
    identifier(id);
    return sqliteTransaction(this.store.db, () => {
      const row = this.store.db.prepare("SELECT status, due_at, data FROM reminders WHERE id=?").get(id);
      check(row, "NOT_FOUND", "提醒不存在", 404);
      const reminder = JSON.parse(row.data);
      const days = input.days;
      check(Number.isInteger(days) && days >= 1 && days <= 30, "INVALID_INPUT", "推迟天数须为 1–30 天");
      const requestId = input.requestId === undefined ? null : identifier(input.requestId);
      if (requestId && reminder.snooze?.requestId === requestId) {
        check(reminder.snooze.days === days, "REQUEST_CONFLICT", "这次推迟已保存且天数不同，请刷新后再调整", 409);
        return { ...reminder, dueAt: row.due_at };
      }
      check(row.status === "pending" && !reminder.outcome, "ALREADY_RECORDED", "这次随访已登记，无需推迟", 409);
      check(!this.patientRow(reminder.patientId).archived, "PATIENT_ARCHIVED", "请先恢复患者档案", 409);
      const dueAt = this.now() + days * 86400000;
      reminder.snooze = { days, until: new Date(dueAt).toISOString(), at: new Date(this.now()).toISOString(), ...(requestId ? { requestId } : {}) };
      this.store.db.prepare("UPDATE reminders SET due_at=?, data=? WHERE id=?").run(dueAt, JSON.stringify(reminder), id);
      this.store.audit(reminder.sessionId, "followup.snoozed", { reminderId: id, days });
      return { ...reminder, dueAt };
    });
  }
  recordContact(patientId, input = {}, { pendingReview = false } = {}) {
    identifier(patientId);
    return sqliteTransaction(this.store.db, () => {
      const patient = this.patientRow(patientId);
      const id = input.requestId ? `contact_${identifier(input.requestId)}` : randomUUID();
      const fingerprint = createHash("sha256").update(JSON.stringify({ pendingReview, title: input.title || "", status: input.status, note: input.note, contactedAt: input.contactedAt || "", nextDueAt: input.nextDueAt || "", nextName: input.nextName || "", noRetryReason: input.noRetryReason || "", contactMethod:input.contactMethod || "", clinical:input.clinical || {} })).digest("hex");
      const existing = this.store.db.prepare("SELECT data FROM reminders WHERE id=?").get(id);
      if (existing) {
        const record = JSON.parse(existing.data);
        check(record.patientId === patientId && record.requestFingerprint === fingerprint, "CONFLICT", "该次联系已保存且内容不同，请刷新记录后追加更正", 409);
        return record;
      }
      // Records written by the care engine or chat archiving carry their origin
      // so they are not shown as contacts the doctor entered by hand.
      const source = input.source?.kind ? { ...input.source } : { kind: "manual" };
      check(Object.hasOwn(CONTACT_SOURCES, source.kind), "INVALID_INPUT", "联系来源无效");
      const record = { id, requestFingerprint: fingerprint, patientId, sessionId: patient.sessionId, title: input.title ? string(input.title, "联系主题", 100) : "主动联系记录", checklist: [], detail: CONTACT_SOURCES[source.kind], source, followUpId: null };
      // Automated lack of reply is an observation, not a doctor's decision to
      // close follow-up. Keep a pending item until the doctor records an outcome.
      if (pendingReview) {
        check(source.kind === "campaign" && input.status === "unreachable", "INVALID_INPUT", "仅自动随访未回复可进入待登记");
        const note = string(input.note, "联系记录", 5000);
        const contactedAt = Date.parse(input.contactedAt);
        check(Number.isFinite(contactedAt) && contactedAt <= this.now() + 60000, "INVALID_INPUT", "联系时间无效");
        record.attempt = { status: "unreachable", note, contactedAt: new Date(contactedAt).toISOString(), recordedAt: new Date(this.now()).toISOString() };
        record.detail = `${note} 请由医生核对并登记后续安排。`;
      }
      this.store.db.prepare("INSERT INTO reminders VALUES (?,?,?,?,?,?)").run(record.id, patientId, "manual-contact", this.now(), "pending", JSON.stringify(record));
      if (pendingReview) {
        this.store.audit(patient.sessionId, "followup.awaiting_review", { reminderId: record.id });
        return record;
      }
      return this.completeReminder(record.id, input);
    });
  }
  addContactAddendum(id, input = {}) {
    identifier(id);
    return sqliteTransaction(this.store.db, () => {
      const row = this.store.db.prepare("SELECT data FROM reminders WHERE id=?").get(id);
      check(row, "NOT_FOUND", "随访记录不存在", 404);
      const record = JSON.parse(row.data);
      check(record.outcome, "INVALID_INPUT", "请先登记联系结果");
      const note = string(input.note, "补充或更正内容", 5000);
      const requestId = input.requestId === undefined ? null : identifier(input.requestId);
      const addenda = record.outcome.addenda || [];
      if (requestId) {
        const previous = addenda.find(entry => entry.requestId === requestId);
        if (previous) {
          check(previous.note === note && previous.expectedRevision === input.expectedRevision, "REQUEST_CONFLICT", "这次补充已保存且内容不同，请先核对记录，再另行补充", 409);
          return record;
        }
      }
      check(!this.patientRow(record.patientId).archived, "PATIENT_ARCHIVED", "请先恢复患者档案", 409);
      check(input.expectedRevision === (record.outcome.revision || 0), "REVISION_CONFLICT", "随访记录已变化，请刷新后重新追加", 409);
      check(addenda.length < 50, "LIMIT_REACHED", "单条联系记录最多追加 50 次，请另建联系记录");
      record.outcome.addenda = [...addenda, { id: randomUUID(), note, recordedAt: new Date(this.now()).toISOString(), ...(requestId ? { requestId, expectedRevision: input.expectedRevision } : {}) }];
      record.outcome.revision = (record.outcome.revision || 0) + 1;
      this.store.db.prepare("UPDATE reminders SET data=? WHERE id=?").run(JSON.stringify(record), id);
      this.store.audit(record.sessionId, "followup.addendum", { reminderId: id, revision: record.outcome.revision });
      return record;
    });
  }
  // 已完成的随访整理成一份文本资料，供「按资料核对档案」使用；
  // 档案本身不在这里改，更新仍以提案形式交医生确认。
  chartNote(id) {
    identifier(id);
    const row = this.store.db.prepare("SELECT data FROM reminders WHERE id=?").get(id);
    check(row, "NOT_FOUND", "随访记录不存在", 404);
    const record = JSON.parse(row.data);
    const outcome = record.outcome;
    check(outcome?.status === "completed", "INVALID_INPUT", "只有已完成的随访可以更新到档案");
    const clinical = outcome.clinical || {};
    check([outcome.note, ...Object.values(clinical)].some((value) => String(value || "").trim()), "INVALID_INPUT", "这次随访没有可更新到档案的内容");
    const day = String(outcome.contactedAt || outcome.recordedAt || "").slice(0, 10);
    const method = { phone: "电话", in_person: "面谈", wechat: "微信", wecom: "企业微信", other: "其他" }[outcome.contactMethod] || "";
    const text = [
      `随访记录：${record.title || "随访"}`,
      `联系时间：${day}${method ? `（${method}）` : ""}`,
      clinical.symptoms && `症状与不适：${clinical.symptoms}`,
      clinical.medications && `用药情况：${clinical.medications}`,
      clinical.results && `检查检验结果：${clinical.results}`,
      clinical.plan && `后续计划：${clinical.plan}`,
      outcome.note && `随访记录原文：${outcome.note}`,
      ...(outcome.addenda || []).map((entry) => `补充：${entry.note}`),
    ].filter(Boolean).join("\n");
    const title = String(record.title || "随访").replace(/[\\/:*?"<>|\s]+/g, "").slice(0, 40);
    return { patientId: record.patientId, name: `随访记录-${day}-${title}.txt`, text };
  }
  completeReminder(id, input = {}) {
    identifier(id);
    return sqliteTransaction(this.store.db, () => {
      const row = this.store.db
        .prepare("SELECT data FROM reminders WHERE id=?")
        .get(id);
      check(row, "NOT_FOUND", "提醒不存在", 404);
      const reminder = JSON.parse(row.data);
      const requestId = input.requestId === undefined ? null : identifier(input.requestId);
      const completionFingerprint = createHash("sha256").update(JSON.stringify(
        Object.fromEntries(["status", "note", "contactedAt", "checkedItems", "noRetryReason", "nextDueAt", "nextName", "contactMethod", "clinical"].map(key => [key, input[key] ?? null])),
      )).digest("hex");
      if (requestId && reminder.outcome?.requestId === requestId) {
        check(reminder.outcome.requestFingerprint === completionFingerprint, "REQUEST_CONFLICT", "这次随访结果已保存且内容不同，请先查看记录，再追加更正", 409);
        return reminder;
      }
      check(
        !reminder.outcome,
        "ALREADY_RECORDED",
        "这次随访已登记，请刷新查看结果",
        409,
      );
      const patient = this.patientRow(reminder.patientId);
      check(
        !patient.archived,
        "PATIENT_ARCHIVED",
        "请先恢复患者档案再登记随访",
        409,
      );
      check(
        ["completed", "unreachable", "declined"].includes(input?.status),
        "INVALID_INPUT",
        "请选择随访结果",
      );
      const contactedAt = input.contactedAt ? Date.parse(input.contactedAt) : this.now();
      check(Number.isFinite(contactedAt) && contactedAt <= this.now() + 60000 && contactedAt >= Date.parse("1900-01-01"), "INVALID_INPUT", "联系时间无效或晚于当前时间");
      const checkedItems = input.checkedItems || [];
      check(
        Array.isArray(checkedItems) &&
          new Set(checkedItems).size === checkedItems.length &&
          checkedItems.every((item) => reminder.checklist?.includes(item)),
        "INVALID_INPUT",
        "核对条目须来自本次随访清单",
      );
      // 已完成联系且勾选了核对条目时，勾选本身就是记录，文字可以不填。
      const note = input.status === "completed" && checkedItems.length && !String(input.note ?? "").trim()
        ? ""
        : string(input.note, "随访记录", 5000);
      const noRetryReason = input.noRetryReason ? string(input.noRetryReason, "不再另行安排的原因", 1000) : "";
      check(input.status !== "unreachable" || input.nextDueAt || noRetryReason,
        "FOLLOWUP_NEXT_ACTION_REQUIRED", "未联系上：请安排下次联系时间，或明确填写不再另行安排的原因。");
      let nextJob = null;
      if (input.nextDueAt) {
        nextJob = this.create(patient.id, {
          name: string(input.nextName || "后续随访", "下次随访名称", 100),
          once: true,
          firstDueAt: input.nextDueAt,
          checklist: reminder.checklist || [],
          externalConsent: false,
        });
      }
      const contactMethod=input.contactMethod || "unspecified";
      check(["unspecified","phone","in_person","wechat","wecom","other"].includes(contactMethod),"INVALID_INPUT","联系方式无效");
      const clinical={};
      for(const key of ["symptoms","medications","results","plan"]) {
        if(input.clinical?.[key]) clinical[key]=string(input.clinical[key],"随访要点",1200);
      }
      check(input.status === "completed" || (!checkedItems.length && !Object.keys(clinical).length),"INVALID_INPUT","未联系上或拒绝随访时，不能勾选已核实项目或填写本次临床反馈；请在联系记录中说明。");
      reminder.outcome = {
        ...(requestId ? { requestId, requestFingerprint: completionFingerprint } : {}),
        contactMethod, clinical,
        ...(input.status === "unreachable" && !nextJob ? { noRetryReason } : {}),
        status: input.status,
        note,
        checkedItems,
        recordedAt: new Date(this.now()).toISOString(),
        contactedAt: new Date(contactedAt).toISOString(),
        revision: 0,
        nextFollowUpId: nextJob?.id || null,
        nextDueAt: nextJob ? new Date(nextJob.nextDue).toISOString() : null,
      };
      this.store.db
        .prepare("UPDATE reminders SET status='done',data=? WHERE id=?")
        .run(JSON.stringify(reminder), id);
      this.store.audit(patient.sessionId, "followup.recorded", {
        reminderId: id,
        status: input.status,
        nextFollowUpId: nextJob?.id || null,
      });
      return reminder;
    });
  }
}

const item = (text) => text;
// Sample questionnaire for the hypertension plan's monthly check-in: symptom
// options carry weights, the home BP reading has its own alert bound.
const HYPERTENSION_MONTHLY = {
  title: "高血压月度自测",
  replyWindowHours: 72,
  questions: [
    {
      id: "bp",
      text: "最近一周晨起自测收缩压平均值是多少？",
      type: "number",
      unit: "mmHg",
      required: true,
      alertIf: { op: "gt", value: 180 },
    },
    {
      id: "dizzy",
      text: "近一周是否有头晕或头痛？",
      type: "single",
      required: true,
      options: [
        { label: "经常", score: 2 },
        { label: "偶尔", score: 1 },
        { label: "没有", score: 0 },
      ],
    },
    {
      id: "adherence",
      text: "降压药是否按医嘱服用？",
      type: "single",
      required: true,
      options: [
        { label: "规律服用", score: 0 },
        { label: "偶尔漏服", score: 1 },
        { label: "经常漏服", score: 2 },
      ],
    },
  ],
  scoring: {
    alert: {
      op: "gte",
      value: 3,
      severity: "warning",
      message: "随访自测症状与依从性评分偏高，建议尽快复核血压管理与用药依从性。",
    },
  },
};
// Built-in plan templates seeded on first use; nodes become one-shot jobs.
const BUILTIN_PLANS = [
  {
    id: "builtin_hypertension",
    builtin: true,
    name: "高血压慢病随访",
    disease: "I10 原发性高血压",
    createdAt: 0,
    nodes: [
      {
        offsetDays: 30,
        title: "1 个月随访",
        items: [item("家庭血压记录"), item("服药依从性"), item("不良反应")],
        questionnaire: HYPERTENSION_MONTHLY,
      },
      {
        offsetDays: 90,
        title: "3 个月随访",
        items: [item("血压达标评估"), item("血钾与肾功能"), item("血脂")],
      },
      {
        offsetDays: 180,
        title: "6 个月评估",
        items: [item("年度心血管风险评估"), item("靶器官损害筛查")],
      },
    ],
  },
  {
    id: "builtin_diabetes",
    builtin: true,
    name: "2 型糖尿病随访",
    disease: "E11 2 型糖尿病",
    createdAt: 0,
    nodes: [
      {
        offsetDays: 30,
        title: "1 个月随访",
        items: [item("血糖监测记录"), item("用药与低血糖事件")],
      },
      {
        offsetDays: 90,
        title: "3 个月随访",
        items: [item("糖化血红蛋白"), item("体重与腰围")],
      },
      {
        offsetDays: 180,
        title: "6 个月并发症筛查",
        items: [item("眼底检查"), item("尿微量白蛋白"), item("足部检查")],
      },
    ],
  },
  {
    id: "builtin_postop",
    builtin: true,
    name: "术后随访",
    disease: "外科术后通用",
    createdAt: 0,
    nodes: [
      {
        offsetDays: 7,
        title: "术后 1 周",
        items: [item("伤口愈合情况"), item("体温与疼痛")],
      },
      {
        offsetDays: 30,
        title: "术后 1 个月",
        items: [item("血常规与生化复查"), item("功能恢复评估")],
      },
      {
        offsetDays: 90,
        title: "术后 3 个月",
        items: [item("影像学复查"), item("肿瘤标志物（如适用）")],
      },
    ],
  },
];
