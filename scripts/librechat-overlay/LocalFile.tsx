import { useEffect, useRef, useState } from 'react';
import type { TFile } from 'librechat-data-provider';

export default function LocalFile({file}: {file: Partial<TFile>}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [url,setUrl] = useState('');
  const [text,setText] = useState<string>();
  const [error,setError] = useState('');
  const image = /^image\/(png|jpeg|gif|webp)$/.test(file.type ?? '');
  const [load,setLoad] = useState(image);
  useEffect(() => {
    if (!load || !file.filepath) return;
    let active = true;
    let object = '';
    void (async () => {
      const path = new URL(file.filepath!, location.origin);
      if (path.origin !== location.origin || !path.pathname.startsWith('/api/files/download/')) throw Error();
      const response = await fetch(path.href);
      if (!response.ok) throw Error();
      const blob = await response.blob();
      const value = blob.type === 'text/plain' ?
        new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(await blob.arrayBuffer()) : undefined;
      if (!active) return;
      object = URL.createObjectURL(blob);
      setUrl(object);
      setText(value);
    })().catch(() => { if (active) setError('Attachment unavailable'); });
    return () => {active = false; if (object) URL.revokeObjectURL(object);};
  }, [file.filepath,load]);
  if (!file.filepath) return <span>{file.filename} · Attachment unavailable</span>;
  return <div className="my-1">
    <button className="rounded-xl border p-2 text-sm" onClick={()=>{setLoad(true);dialog.current?.showModal()}}>
      {image && url && <img className="max-h-48 rounded-lg" src={url} alt={file.filename} />}
      {file.filename} {error}
    </button>
    <dialog ref={dialog} className="bg-surface-primary text-text-primary fixed m-auto max-h-[85vh] max-w-[85vw] rounded-xl border p-4 shadow-xl backdrop:bg-black/50">
      <div className="mb-3 flex items-center gap-4"><strong>{file.filename}</strong>
        {text !== undefined && <button onClick={()=>void navigator.clipboard.writeText(text).catch(()=>setError('Copy failed'))}>Copy text</button>}
        {url && <a href={url} download={file.filename || 'attachment'}>Save as…</a>}
        <button onClick={()=>dialog.current?.close()}>Close</button>
      </div>
      {error || (!url && 'Loading…')}
      {image && url && <img className="max-h-[70vh] max-w-full" src={url} alt={file.filename}/>}
      {text !== undefined && <pre className="overflow-auto whitespace-pre-wrap">{text}</pre>}
    </dialog>
  </div>;
}
