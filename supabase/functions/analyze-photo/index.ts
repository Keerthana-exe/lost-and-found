// POST { paths: string[] }  — analyse found-item photos already uploaded to the private `found-photos` bucket.
import { admin, analysePhotos, handle, HttpError, limit, requireUser } from "../_shared/common.ts";

handle(async (req) => {
  const user = await requireUser(req);
  const { paths } = await req.json().catch(() => ({}));
  if (!Array.isArray(paths) || !paths.length || paths.length > 4 || paths.some((p) => typeof p !== "string" || p.includes("..")))
    throw new HttpError(400, "bad_request", "Send between 1 and 4 uploaded photo paths.");
  const adm = admin();
  await limit(adm, user.id, "analyze-photo", 12);
  const { analysis, cached } = await analysePhotos(adm, user.id, "found-photos", paths);
  return { analysis, cached };
});
