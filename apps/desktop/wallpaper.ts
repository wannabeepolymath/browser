import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { extname } from "node:path";
import type { WebContents } from "electron";

export type Wallpaper = { id: string; jpg: string; motion?: { data: string; type: string } };
const types: Record<string, string> = {
  ".gif": "image/gif",
  ".png": "image/png",
  ".webp": "image/webp",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
};
// Decode in Chromium's sandbox. Only the selected image bytes and a known MIME type
// enter the isolated world. Never put a filename or user-supplied script in it.
export async function readWallpaper(path: string, chrome: WebContents): Promise<Wallpaper> {
  const type = types[extname(path).toLowerCase()];
  if (!type) throw Error("Unsupported image");
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let data: string;
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size < 1 || stat.size > 12 * 1024 * 1024)
      throw Error("Wallpaper size");
    const bytes = Buffer.alloc(stat.size);
    if ((await file.read(bytes)).bytesRead !== stat.size) throw Error("Image changed");
    data = bytes.toString("base64");
  } finally {
    await file.close();
  }
  const image = await chrome.executeJavaScriptInIsolatedWorld(1003, [
    {
      code: `(async()=>{
    const decoder=new ImageDecoder({data:Uint8Array.fromBase64("${data}"),type:"${type}"});
    try{
      await decoder.tracks.ready;
      const track=decoder.tracks.selectedTrack;
      if (!track || track.frameCount>600) throw Error("Too many frames");
      const {image}=await decoder.decode({frameIndex:0});
      try{
        const w=image.displayWidth, h=image.displayHeight;
        if(w*h>40000000 || (track.animated && w*h*track.frameCount>300000000)) throw Error("Image size");
        const scale=Math.min(1,2400/Math.max(w,h));
        const canvas=document.createElement("canvas");
        canvas.width=Math.max(1,Math.round(w*scale));
        canvas.height=Math.max(1,Math.round(h*scale));
        canvas.getContext("2d").drawImage(image,0,0,canvas.width,canvas.height);
        return {jpg:canvas.toDataURL("image/jpeg",0.87).split(",")[1],animated:track.animated};
      }finally{image.close()}
    }finally{decoder.close()}
  })()`,
    },
  ]);
  if (!image?.jpg) throw Error("Decode failed");
  return {
    id: crypto.randomUUID(),
    jpg: image.jpg,
    ...(image.animated && { motion: { data, type } }),
  };
}
