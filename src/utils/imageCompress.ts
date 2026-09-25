/**
 * Canvas 图片压缩工具
 *
 * 与 src/offscreen/imageCompressor.js 的压缩逻辑保持一致（该文件是手工维护的静态副本，
 * 不参与 Vite 构建）。本模块供 background 在无 offscreen API 的浏览器（Firefox event
 * page 自带 DOM）中直接调用。
 */

export interface CompressOptions {
  dataUrl: string;
  maxWidth: number;
  maxHeight: number;
  quality: number;
  mimeType: string;
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => resolve(reader.result as string);
    reader.onerror = reject;
    reader.readAsDataURL(blob);
  });
}

export function compressImageWithCanvas({
  dataUrl,
  maxWidth,
  maxHeight,
  quality,
  mimeType,
}: CompressOptions): Promise<string> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.src = dataUrl;
    img.onload = () => {
      const canvas = document.createElement('canvas');
      const ctx = canvas.getContext('2d');
      if (!ctx) {
        return reject(new Error('Failed to get canvas context'));
      }

      let width = img.width;
      let height = img.height;
      if (width > maxWidth || height > maxHeight) {
        const ratio = Math.min(maxWidth / width, maxHeight / height);
        width *= ratio;
        height *= ratio;
      }

      canvas.width = width;
      canvas.height = height;
      ctx.drawImage(img, 0, 0, width, height);

      canvas.toBlob(
        (blob) => {
          if (!blob) {
            return reject(new Error('Canvas to Blob conversion failed'));
          }
          // Firefox 的 canvas 不支持 WebP 编码，请求 webp 会静默回退 PNG（体积大数倍），此时改用 JPEG
          if (blob.type !== mimeType && mimeType === 'image/webp') {
            canvas.toBlob(
              (jpegBlob) => {
                if (!jpegBlob) {
                  return reject(new Error('Canvas to Blob conversion failed'));
                }
                blobToDataUrl(jpegBlob).then(resolve, reject);
              },
              'image/jpeg',
              quality
            );
            return;
          }
          blobToDataUrl(blob).then(resolve, reject);
        },
        mimeType,
        quality
      );
    };
    img.onerror = () => reject(new Error('Image decode failed'));
  });
}
