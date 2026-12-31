import { useEffect, useRef, useState } from 'react';
import type { TFile } from 'librechat-data-provider';

export default function LocalFile({file, compact}: {file: Partial<TFile>; compact?: boolean}) {
  return <FilePreview key={file.filepath} file={file} compact={compact}/>;
}

function FilePreview({file, compact}: {file: Partial<TFile>; compact?: boolean}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [url,setUrl] = useState('');
  const [text,setText] = useState<string>();
  const [error,setError] = useState('');
  const image = /^image\/(png|jpeg|gif|webp)$/.test(file.type ?? '');
  const [load,setLoad] = useState(image && !compact);
  const [attempt,retry] = useState(0);
  const [wrap,setWrap] = useState(true);
  const outside = useRef(false);
  useEffect(() => {
    if (!load || !file.filepath) return;
    const controller = new AbortController();
    setError('');
    setUrl('');
    setText(undefined);
    let active = true;
    let object = '';
    void (async () => {
      const path = new URL(file.filepath!, location.origin);
      if (path.origin !== location.origin || !path.pathname.startsWith('/api/files/download/')) throw Error();
      const response = await fetch(path.href, {signal: controller.signal});
      if (!response.ok) {
        if (active) setError(response.status === 404 ? 'Attachment not found in this chat.' : 'Could not load attachment (' + response.status + ').');
        return;
      }
      const blob = await response.blob();
      const value = blob.type.split(';')[0] === 'text/plain' ?
        new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(await blob.arrayBuffer()) : undefined;
      if (!active) return;
      object = URL.createObjectURL(blob);
      setError('');
      setUrl(object);
      setText(value);
    })().catch(error => { if (active) setError(error instanceof TypeError ? 'Could not read attachment or decode UTF-8.' : 'Attachment unavailable.'); });
    return () => {active = false; controller.abort(); if (object) URL.revokeObjectURL(object);};
  }, [file.filepath,load,attempt]);
  if (!file.filepath) return <span>{file.filename} · Attachment unavailable</span>;
  return <div className="my-1">
    <button type="button" className="flex max-w-full items-center gap-2 rounded-xl border p-2 text-sm" title={file.filename}
      onClick={()=>{setLoad(true);dialog.current?.showModal()}}>
      {image && url && !compact ? <img className="max-h-48 rounded-lg" src={url} alt="" /> : <span aria-hidden>▤</span>}
      <span className="truncate">{file.filename}</span>
    </button>
    <dialog ref={dialog} aria-label={file.filename} className="xim-viewer bg-surface-primary text-text-primary"
      onPointerDown={e=>{outside.current=e.target===e.currentTarget}}
      onClick={e=>{if(outside.current && e.target===e.currentTarget) dialog.current?.close()}}>
      <div className="flex min-h-0 flex-col">
        <header className="flex shrink-0 flex-wrap items-center gap-3 border-b p-4 text-sm">
          <div className="min-w-0 flex-1">
            <strong className="block truncate" title={file.filename}>{file.filename}</strong>
            <small>{file.type} · {file.bytes?.toLocaleString() ?? 'Unknown'} bytes</small>
          </div>
          {text !== undefined && <>
            <button type="button" aria-pressed={wrap} onClick={()=>setWrap(!wrap)}>Wrap</button>
            <button type="button" onClick={()=>void navigator.clipboard.writeText(text).catch(()=>setError('Copy failed'))}>Copy text</button>
          </>}
          {url && <a href={url} download={file.filename || 'attachment'}>Save as…</a>}
          <button type="button" className="xim-dismiss" title="Close preview" aria-label="Close preview"
            onClick={()=>dialog.current?.close()}>×</button>
        </header>
        <div className="min-h-0 select-text overflow-auto p-4">
          {error && <p role="alert">{error} {!url && <button type="button" onClick={()=>{setError('');retry(n=>n+1)}}>Retry</button>}</p>}
          {!error && !url && 'Loading…'}
          {image && url && <img className="mx-auto max-w-full" src={url} alt={file.filename}/>}
          {!image && url && text === undefined && 'Preview unavailable. Save a copy to view this file.'}
          {text !== undefined && <>
            <small>{text.split('\n').length} lines · {text.length.toLocaleString()} characters</small>
            <pre className="mt-3 font-mono text-sm" style={{whiteSpace:wrap?'pre-wrap':'pre',overflowWrap:'anywhere'}}>{text}</pre>
          </>}
        </div>
      </div>
    </dialog>
  </div>;
}
