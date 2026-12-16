import { useEffect, useState } from 'react';
import { api } from './agent-runtime';
import { assessOcrQuality, OCR_QUALITY_LABELS } from '../shared/ocr-quality.mjs';
import { splitOcrPages, cleanText } from '../shared/ocr-pages.mjs';

function MaterialImage({ sessionId, artifactId, name, onZoom }) {
  const identity = `${sessionId}:${artifactId}`;
  const [image, setImage] = useState(null), [attempt, setAttempt] = useState(0);
  const current = image?.identity === identity ? image : null;
  useEffect(() => {
    let alive = true, objectUrl;
    const controller = new AbortController();
    setImage({identity, url:'', error:''});
    api(`/api/workspaces/${sessionId}/artifacts/${artifactId}`, { raw: true, signal: controller.signal })
      .then((r) => r.blob()).then((blob) => {
        objectUrl = URL.createObjectURL(blob);
        if (alive) setImage({identity, url:objectUrl, error:''}); else URL.revokeObjectURL(objectUrl);
      }).catch((e) => { if (alive) setImage({identity, url:'', error:e.message}); });
    return () => { alive = false; controller.abort(); if (objectUrl) URL.revokeObjectURL(objectUrl); };
  }, [sessionId, artifactId, identity, attempt]);
  return <figure style={{ margin: '8px 0' }}>{current?.url ? <>
    <img src={current.url} alt={name} loading="lazy" className="ocr-image" title="点击放大" onClick={() => onZoom?.({ url:current.url, name })}
      onError={() => setImage(value => value?.url === current.url ? {identity, url:'', error:'原图文件无法显示，请核对文件格式后重试。'} : value)} />
    <small className="ocr-image-tools"><a href={current.url} download={name}>下载原图</a></small>
  </> : current?.error ? <div role="alert"><p>{current.error}</p><button className="secondary" onClick={()=>{setImage({identity,url:'',error:''});setAttempt(value=>value+1);}}>重新读取原图</button></div> : <small role="status">读取图片…</small>}</figure>;
}

const METHOD_LABELS = { 'local-ocr': '本地识别', vision: '视觉模型', 'pdf-text': 'PDF 文字层' };

// 未识别的图片资料正文是给 Agent 的索引指令（session-bridge 生成），
// 不是 OCR 结果；医生界面上必须显示占位说明而不是这段内部指令。
const AGENT_INDEX_MARK = '本条索引不是 OCR 结果';
const displayText = (text) => ((text || '').includes(AGENT_INDEX_MARK) ? '' : text);
const INDEX_PLACEHOLDER = '这份图片还没有识别文字。点下方「用识别模型重新识别并整理」开始识别；识别前可直接点开原图核对。';

// 质量等级：优先读服务端在识别时算好的分，旧资料没有分时按同一算法现算兜底。
export function materialQualityLevel(file) {
  const stored = file?.extraction?.ocr?.quality?.level;
  if (stored) return stored;
  if (file?.extraction?.ocr?.status === 'ready') return assessOcrQuality(file.text || '').level;
  return null;
}

export function MaterialDetails({ file, sessionId, visionSupported = null, onChanged, onError, initiallyOpen = false, onEditingChange, preview }) {
  const [open, setOpen] = useState(initiallyOpen);
  const [mode, setMode] = useState('compare');
  const [editing, setEditing] = useState(false);
  const [draftText, setDraftText] = useState('');
  const [editRevision, setEditRevision] = useState(0);
  const [conflict, setConflict] = useState(null);
  const [editError, setEditError] = useState('');
  const [busy, setBusy] = useState(false);
  const [zoom, setZoom] = useState(null);
  const [zoomScale, setZoomScale] = useState(1);
  useEffect(() => {
    onEditingChange?.(editing || busy);
    return () => onEditingChange?.(false);
  }, [editing, busy, onEditingChange]);
  const e = file.extraction;
  // 纯文本资料（txt/md/csv/json）没有 extraction：保留原来的「查看文字内容」折叠块。
  if (!e) return <><details open={open} onToggle={event => setOpen(event.currentTarget.open)}><summary>查看文字内容</summary><pre>{file.text || '暂无可读取文字'}</pre></details>{!open && preview && <p className="file-preview">{preview}</p>}</>;
  const images = e.type === 'image' ? [{ artifactId: e.artifactId }] : e.pageImages || [];
  const label = e.type === 'image' ? '图片 · 可核对原图与识别文字'
    : e.type === 'text' ? '文本资料 · 已由医生修正'
    : e.type === 'docx_text' ? 'Word 抽取文本 · 未保存原件'
    : e.type === 'xlsx_text' ? 'Excel 抽取文本 · 保留工作表与单元格 · 未保存原件'
    : `PDF · ${e.pageCount} 页 · ${images.length ? `${images.length} 页扫描图记录` : '抽取文本'} · 未保存 PDF 原件`;
  const level = materialQualityLevel(file);
  const method = METHOD_LABELS[e.ocr?.method] || '';
  const previous = e.ocrPrevious?.method ? `上次：${METHOD_LABELS[e.ocrPrevious.method] || e.ocrPrevious.method}` : '';
  const edited = e.edited?.at ? `已由医生修正 · ${new Date(e.edited.at).toLocaleString('zh-CN')}` : '';
  const canReprepare = images.length > 0;

  const reprepare = async () => {
    setBusy(true);
    onChanged?.('正在重新识别这份资料，通常需要十几秒到一分钟，请保持页面打开…');
    try {
      const outcome = await api(`/api/sessions/${sessionId}/files/${file.id}/prepare`, 'POST', { force: true, preferVision: true, refreshRecord: true });
      if (outcome.refreshError) onError?.(`重新识别完成，但发起病历重新整理失败：${outcome.refreshError}`);
      else if (outcome.refresh) onChanged?.(`已用识别模型重新识别「${file.name}」，正在按新文本重新整理病历，有出入的条目会列在患者页上方等你核对。`);
      else onChanged?.();
    } catch (error) { onError?.(error.message); }
    finally { setBusy(false); }
  };
  const saveText = async () => {
    setBusy(true); setEditError('');
    try {
      await api(`/api/sessions/${sessionId}/files/${file.id}/text`, 'PUT', { text: draftText, expectedRevision: editRevision });
      setEditing(false);
      onChanged?.();
    } catch (error) {
      setEditError(error.message);
      if (error.code === 'REVISION_CONFLICT') {
        try {
          const session = await api(`/api/sessions/${sessionId}`);
          const latest = session.files.find(f=>f.id === file.id);
          if (!latest) throw new Error('资料已移除');
          setConflict(latest);
        } catch (loadError) { setEditError(`${error.message}；读取失败：${loadError.message}。修正草稿已保留，可再次保存以重试。`); }
      }
    }
    finally { setBusy(false); }
  };
  const textPane = editing
    ? <div className="ocr-text-edit">
      <textarea value={draftText} onChange={(event) => setDraftText(event.target.value)} rows={14} aria-label={`修正 ${file.name} 的识别文本`} />
      <small>直接修改识别文字后保存；行号可能变化，已保存档案中的来源引用不会自动更新。</small>
      {editError && <p role="alert" className="error">{editError}</p>}
      {conflict && <section aria-label="识别文字版本核对"><h4>最新文字（只读）</h4><pre>{conflict.text}</pre><p>上方保留本地草稿。请对照最新文字合并，尤其核对否定词；确认后仍需保存修正。</p><button disabled={busy} onClick={()=>{setEditRevision(conflict.revision || 0);setConflict(null);setEditError('');}}>已核对最新文字，继续编辑</button></section>}
      <div><button className="primary" disabled={busy || !!conflict || !draftText.trim()} onClick={saveText}>保存修正</button>
        <button className="secondary" disabled={busy} onClick={() => { setEditing(false); setDraftText(''); setConflict(null); setEditError(''); }}>取消</button></div>
    </div>
    : null;

  // 逐页对照：把识别文本拆回页单元，图按页号挂载；解析不出页结构时退回「全部图 + 全文」。
  const { pages, fallback } = splitOcrPages(file.text);
  const imagesByPage = new Map(images.map((image) => [image.page ?? 'solo', image.artifactId]));
  const pageRows = pages.map((page, index) => {
    const artifactId = imagesByPage.get(page.page ?? 'solo')
      ?? (fallback && index === 0 ? imagesByPage.get('solo') : null)
      ?? (!fallback && pages.length === 1 ? imagesByPage.get('solo') : null);
    return { ...page, artifactId, key: page.page ?? `p${index}` };
  });
  for (const [key, artifactId] of imagesByPage) {
    if (key === 'solo' || pageRows.some((row) => String(row.page) === String(key))) continue;
    pageRows.push({ page: key, method: null, text: '', artifactId, key: `img${key}` });
  }
  pageRows.sort((a, b) => (a.page ?? 0) - (b.page ?? 0));
  const singlePage = pageRows.length === 1;

  const compareBody = fallback || !pageRows.length
    ? <div className="ocr-compare">
      {images.map((image) => <MaterialImage key={image.artifactId} sessionId={sessionId} artifactId={image.artifactId} name={image.page ? `${file.name}-第${image.page}页.jpg` : file.name} onZoom={setZoom} />)}
      {!editing && <pre>{displayText(cleanText(file.text)) || INDEX_PLACEHOLDER}</pre>}
    </div>
    : <div className="ocr-pages">
      {pageRows.map((row) => <section className="ocr-page" key={row.key}>
        <header className="ocr-page-head">
          <b>{singlePage ? '原图与识别文字' : `第 ${row.page} 页`}</b>
          {row.method && <span className="ocr-badge plain">{METHOD_LABELS[row.method] || row.method}</span>}
        </header>
        <div className={row.artifactId ? 'ocr-page-body' : 'ocr-page-body text-only'}>
          {row.artifactId
            ? <MaterialImage sessionId={sessionId} artifactId={row.artifactId} name={singlePage ? file.name : `${file.name}-第${row.page}页.jpg`} onZoom={setZoom} />
            : null}
          {displayText(row.text)
            ? <pre>{row.text}</pre>
            : <pre className="ocr-page-empty">{row.text ? INDEX_PLACEHOLDER : `本页没有识别文字；${row.artifactId ? '请点开上方原图核对。' : '该页未保存扫描图。'}`}</pre>}
        </div>
      </section>)}
    </div>;

  return <><small>{label}</small>
    {(level || method || previous || edited) && <p className="ocr-meta">
      {level && <span className={`ocr-badge ${level}`}>{OCR_QUALITY_LABELS[level]}</span>}
      {method && <span className="ocr-badge plain">{method}</span>}
      {previous && <span className="ocr-badge plain">{previous}</span>}
      {edited && <span className="ocr-badge plain">{edited}</span>}
    </p>}
    <details open={open} onToggle={(event) => setOpen(event.currentTarget.open)}><summary>{images.length ? `查看${e.type === 'image' ? '原图' : '扫描页'}与识别文字对照` : '查看文字内容'}</summary>
      {open && (images.length === 0 ? <pre>{file.text || '暂无可读取文字'}</pre> : <>
        <div className="ocr-seg" role="tablist" aria-label="对照方式">
          <button className={mode === 'compare' ? 'active' : ''} onClick={() => setMode('compare')}>图文对照</button>
          <button className={mode === 'text' ? 'active' : ''} onClick={() => setMode('text')}>仅文字</button>
        </div>
        {editing ? textPane : <>
          {mode === 'compare' && compareBody}
          {mode === 'text' && <pre className="ocr-text-only">{displayText(cleanText(file.text)) || INDEX_PLACEHOLDER}</pre>}
        </>}
      </>)}
    </details>
    {!open && preview && <p className="file-preview">{preview}</p>}
    {canReprepare && visionSupported !== null && <div className="ocr-actions">
      {visionSupported
        ? <button className="secondary" disabled={busy} onClick={reprepare}>用识别模型重新识别并整理</button>
        : <small className="muted">暂无可用的图片识别模型；可在模型设置中勾选「此模型支持图片」，或在「文字识别（OCR）」中配置专用识别模型后重新识别。</small>}
      {!editing && <button className="text-button" disabled={busy} onClick={() => { setDraftText(file.text || ''); setEditRevision(file.revision || 0); setConflict(null); setEditError(''); setEditing(true); setOpen(true); }}>修正文字</button>}
    </div>}
    {zoom && <div className="ocr-lightbox" role="dialog" aria-label={`查看 ${zoom.name} 原图`} onClick={() => { setZoom(null); setZoomScale(1); }}
      onWheel={(event) => setZoomScale((s) => Math.min(5, Math.max(0.5, s * (event.deltaY < 0 ? 1.15 : 0.87))))}>
      <img src={zoom.url} alt={zoom.name} style={{ transform: `scale(${zoomScale})` }} />
      <small>点击任意位置关闭 · 滚轮缩放（{Math.round(zoomScale * 100)}%）</small>
    </div>}
  </>;
}
