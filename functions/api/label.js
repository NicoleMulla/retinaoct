/**
 * Blind student labelling: read and write one student's answers.
 *
 *   GET  /api/label?dataset=irhrf-200-v1&id=<token>
 *        -> { progress: { "<image_id>": n_answered } }   one row per image
 *   GET  /api/label?dataset=…&id=…&image_id=123
 *        -> { values: { biomarker: "present"|"absent"|"unsure" } }
 *   POST /api/label  { dataset, id, image_id, biomarker, value|null }
 *
 * `value: null` removes the row, returning that biomarker to unassigned —
 * which is the absence of a row, never a stored value. Keeping "not looked
 * at" distinct from "looked at and unsure" is the whole reason the control
 * has four states rather than three.
 *
 * The token is the only credential. It is checked against label_users on
 * every call, so an unknown or guessed token reads nothing and writes
 * nothing. Tokens are ~50 bits of entropy precisely so a student cannot
 * probe near their own and find a colleague's answers.
 *
 * NOTHING here ever returns a model or expert label. A student seeing what
 * the model said would end the blinding, so the endpoint has no path to it.
 *
 * ON ROW READS (CLAUDE.md): labels' primary key is
 * (dataset, user_token, image_id, biomarker). Progress reads the
 * (dataset, user_token) prefix — at most one row per image in the set, 200 —
 * and a single image reads a longer prefix, 12 rows. Neither scans. Paging
 * through the set costs nothing at all, because the image list is a static
 * manifest the browser already holds.
 */
const MODEL_BM = new Set([
  "atrophy_thinning", "drt_me", "ez_disruption", "fluid_irf", "fluid_srf",
  "ir_hemorrhages", "ir_hrf", "preretinal_tissue", "shrm",
  "vitreous_debris", "vitreous_full", "vitreous_partial",
]);
const VALUES = new Set(["present", "absent", "unsure"]);
const NAME_RE = /^[a-z0-9-]{3,40}$/;
const TOKEN_RE = /^[a-z0-9]{6,40}$/;

const fail = (status, error, extra = {}) =>
  Response.json({ error, ...extra }, { status, headers: { "cache-control": "no-store" } });

const ok = (body) =>
  Response.json(body, { headers: { "cache-control": "no-store" } });

/** Both must be real, and the token must exist. Two indexed single-row reads. */
async function auth(env, dataset, token) {
  if (!NAME_RE.test(dataset || "")) return "That dataset name is not valid.";
  if (!TOKEN_RE.test(token || "")) return "That participant ID is not valid.";
  const ds = await env.DB.prepare(
    "SELECT name FROM label_datasets WHERE name = ?").bind(dataset).first();
  if (!ds) return "No such dataset.";
  const u = await env.DB.prepare(
    "SELECT token FROM label_users WHERE token = ?").bind(token).first();
  // Deliberately the same message for an unknown token as for a wrong one:
  // no hint that a guess was close.
  if (!u) return "That participant ID is not recognised.";
  return null;
}

export async function onRequestGet({ request, env }) {
  const q = new URL(request.url).searchParams;
  const dataset = q.get("dataset"), token = q.get("id");
  const bad = await auth(env, dataset, token);
  if (bad) return fail(403, bad, { code: "not_authorised" });

  const imageId = q.get("image_id");
  if (imageId != null) {
    const id = parseInt(imageId, 10);
    if (!Number.isInteger(id)) return fail(400, "Bad image_id.", { code: "bad_image_id" });
    const r = await env.DB.prepare(
      `SELECT biomarker, value FROM labels
       WHERE dataset = ? AND user_token = ? AND image_id = ?`
    ).bind(dataset, token, id).all();
    return ok({ image_id: id, values: Object.fromEntries(r.results.map(x => [x.biomarker, x.value])) });
  }

  // How many of the twelve are answered per image, so the UI can show which
  // scans are done without fetching every answer.
  const r = await env.DB.prepare(
    `SELECT image_id, COUNT(*) AS n FROM labels
     WHERE dataset = ? AND user_token = ? GROUP BY image_id`
  ).bind(dataset, token).all();
  return ok({ progress: Object.fromEntries(r.results.map(x => [x.image_id, x.n])) });
}

export async function onRequestPost({ request, env }) {
  let b;
  try { b = await request.json(); }
  catch { return fail(400, "Expected a JSON body.", { code: "bad_json" }); }

  const dataset = b && b.dataset, token = b && b.id;
  const bad = await auth(env, dataset, token);
  if (bad) return fail(403, bad, { code: "not_authorised" });

  const id = parseInt(b && b.image_id, 10);
  if (!Number.isInteger(id) || id < 1) {
    return fail(400, "image_id must be a positive integer.", { code: "bad_image_id" });
  }
  // The image must belong to this dataset. Without this check a token could
  // record answers against any of the 153,045 scans and quietly pollute the
  // results.
  const inSet = await env.DB.prepare(
    "SELECT 1 AS x FROM label_dataset_images WHERE dataset = ? AND image_id = ?"
  ).bind(dataset, id).first();
  if (!inSet) return fail(400, "That image is not in this dataset.", { code: "not_in_dataset" });

  const biomarker = String((b && b.biomarker) || "");
  if (!MODEL_BM.has(biomarker)) return fail(400, "Unknown biomarker.", { code: "bad_biomarker" });

  const value = b && b.value == null ? null : String(b.value);
  if (value !== null && !VALUES.has(value)) {
    return fail(400, "value must be present, absent, unsure or null.", { code: "bad_value" });
  }

  try {
    if (value === null) {
      await env.DB.prepare(
        `DELETE FROM labels WHERE dataset = ? AND user_token = ? AND image_id = ? AND biomarker = ?`
      ).bind(dataset, token, id, biomarker).run();
    } else {
      await env.DB.prepare(
        `INSERT INTO labels (dataset, user_token, image_id, biomarker, value, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(dataset, user_token, image_id, biomarker) DO UPDATE SET
           value = excluded.value, updated_at = excluded.updated_at`
      ).bind(dataset, token, id, biomarker, value, new Date().toISOString()).run();
    }
    return ok({ image_id: id, biomarker, value });
  } catch (e) {
    return fail(500, "Could not save that answer.",
                { code: "write_failed", detail: String(e && e.message || e) });
  }
}
