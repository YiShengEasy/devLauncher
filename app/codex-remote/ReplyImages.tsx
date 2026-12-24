import { t as tr } from "./locale";
import { useEffect, useRef, useState } from "react";
import { Button, Image } from "antd";
import { ImageOff, RotateCw } from "lucide-react";
import { officeUrl } from "./office-route";
import { directImage, onDirect } from "./transport";
import type { ReplyImage } from "./api";

function Picture({ image }: { image: ReplyImage }) {
  const figure = useRef<HTMLElement>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const path = "image?ref=" + encodeURIComponent(image.ref) + (attempt ? "&retry=" + attempt : "");
  const [src, setSrc] = useState<string>();
  useEffect(() => {
    const controller = new AbortController();
    let blobUrl: string | undefined;
    const url = officeUrl(path);
    let observer: IntersectionObserver | undefined;
    function load() {
      observer?.disconnect();
      void directImage(path, controller.signal).then(blob => {
        if (controller.signal.aborted) return;
        if (blob) blobUrl = URL.createObjectURL(blob);
        setSrc(blobUrl ?? url);
      }).catch(() => { if (!controller.signal.aborted) setFailed(true); });
    }
    if (!onDirect()) setSrc(url);
    else {
      setSrc(undefined);
      if (figure.current && typeof IntersectionObserver !== "undefined") {
        observer = new IntersectionObserver(entries => {
          if (entries.some(entry => entry.isIntersecting)) load();
        }, { rootMargin: "300px" });
        observer.observe(figure.current);
      } else load();
    }
    return () => {
      observer?.disconnect();
      controller.abort();
      if (blobUrl) URL.revokeObjectURL(blobUrl);
    };
  }, [path]);
  return <figure ref={figure} className="reply-picture">
    {failed ? <div className="picture-error">
      <ImageOff size={19} />{tr("图片未加载，原文件可能已失效", "Image missing or expired")}
      <Button size="small" type="link" icon={<RotateCw size={14} />} onClick={() => {
        setAttempt(n => n + 1);
        setFailed(false);
      }}>{tr("重试", "Retry")}</Button>
    </div> : src && <Image src={src} loading="lazy" decoding="async" alt={image.alt}
      width="100%" onError={() => setFailed(true)} preview={{ cover: false }} />}
    <figcaption>{image.alt}</figcaption>
  </figure>;
}

export function Pictures({ images }: { images: ReplyImage[] }) {
  return <Image.PreviewGroup styles={{ popup: { mask: { background: "rgba(9, 14, 23, .94)" } } }}>
    {images.map(image => <Picture key={image.ref} image={image} />)}
  </Image.PreviewGroup>;
}
