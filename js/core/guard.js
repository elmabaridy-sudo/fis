// Reading controls that only exist on some renders.
//
// A view can return an empty state instead of its full markup, and mount() still
// runs. Reading $('#'+id).value there throws and the whole page shows "خطأ في
// عرض الصفحة" — the analyst sees a crash instead of the explanation. This makes
// the miss explicit: either every control is there, or the caller gets null and
// draws nothing.

export function readAll($, root, ids) {
  if (!Array.isArray(ids) || !ids.length) return null;
  const out = {};
  for (const id of ids) {
    const el = $(id, root);
    if (!el) return null;
    out[id] = el;
  }
  return out;
}
