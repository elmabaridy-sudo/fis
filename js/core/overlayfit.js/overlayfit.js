// Where the video's picture actually is inside its element.
//
// The <video> element keeps the aspect ratio of the file, but the element's box
// is whatever CSS gives it (100% width, capped height). When the two disagree
// the browser letterboxes the picture inside the box. An overlay canvas sized to
// the element is then stretched wider or taller than the picture, and every box
// it draws lands beside the player instead of on him.
//
// fitRect returns the rectangle of the picture inside the element, in element
// pixels, so the overlay can be placed exactly over the picture.

export function fitRect(rect, videoW, videoH) {
  const w = Math.max(1, Number(rect?.width) || 0);
  const h = Math.max(1, Number(rect?.height) || 0);
  const vw = Number(videoW) || 0, vh = Number(videoH) || 0;
  if (!vw || !vh) return { left: 0, top: 0, width: w, height: h, scale: 1 };
  const scale = Math.min(w / vw, h / vh);
  const width = vw * scale, height = vh * scale;
  return { left: (w - width) / 2, top: (h - height) / 2, width, height, scale };
}
