// Netlify Function: sends photo jobs to Replicate and reports their status.
// Needs one environment variable in Netlify: REPLICATE_API_TOKEN
const API = "https://api.replicate.com/v1";
const MAX_CHARS = 2.8 * 1024 * 1024; // per image, as base64 text

// Each tool maps to a Replicate model. Override any model with an environment variable.
// Always confirm the model name and its input field names on replicate.com before using it.
const TOOLS = {
  bg: {
    model: process.env.MODEL_BG || "851-labs/background-remover",
    input: d => ({ image: d.image }),
  },
  up: {
    model: process.env.MODEL_UP || "nightmareai/real-esrgan",
    input: d => ({ image: d.image, scale: 4, face_enhance: true }),
  },
  edit: {
    model: process.env.MODEL_EDIT || "black-forest-labs/flux-kontext-pro",
    input: d => ({ [process.env.EDIT_IMAGE_FIELD || "input_image"]: d.image, prompt: d.prompt }),
  },
  // Face swap. Default model takes "input_image" (target) and "swap_image" (face).
  // Other swap models on Replicate use the same two field names; change MODEL_SWAP to try them.
  swap: {
    model: process.env.MODEL_SWAP || "cdingram/face-swap",
    input: d => ({
      [process.env.SWAP_FACE_FIELD || "swap_image"]: d.face,
      [process.env.SWAP_TARGET_FIELD || "input_image"]: d.target,
    }),
  },
  // Head swap stays off until you set MODEL_HEAD (a Replicate model name).
  // Field names default to source_image (head to use) and target_image (photo that receives it).
  head: process.env.MODEL_HEAD && {
    model: process.env.MODEL_HEAD,
    input: d => ({
      [process.env.HEAD_SOURCE_FIELD || "source_image"]: d.face,
      [process.env.HEAD_TARGET_FIELD || "target_image"]: d.target,
    }),
  },
};

const json = (statusCode, body) => ({
  statusCode,
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body),
});
const isImage = s => typeof s === "string" && /^data:image\/(jpeg|png|webp);base64,/.test(s) && s.length < MAX_CHARS;
const headers = () => ({
  Authorization: "Bearer " + process.env.REPLICATE_API_TOKEN,
  "Content-Type": "application/json",
});

exports.handler = async event => {
  if (!process.env.REPLICATE_API_TOKEN) return json(500, { error: "Server is missing REPLICATE_API_TOKEN." });

  try {
    // Status check: GET ?id=...
    if (event.httpMethod === "GET") {
      const id = (event.queryStringParameters || {}).id || "";
      if (!/^[a-z0-9]+$/i.test(id)) return json(400, { error: "Bad job id." });
      const r = await fetch(`${API}/predictions/${id}`, { headers: headers() });
      const p = await r.json();
      if (!r.ok) return json(r.status, { error: p.detail || "Could not check the job." });
      const out = Array.isArray(p.output) ? p.output[0] : p.output;
      return json(200, { status: p.status, output: out || null, error: p.error || null });
    }

    // New job: POST JSON
    if (event.httpMethod !== "POST") return json(405, { error: "Use POST." });
    const d = JSON.parse(event.body || "{}");
    const tool = TOOLS[d.tool];
    if (!tool) return json(501, { error: "This tool is not turned on yet." });
    if (d.consent !== true) return json(400, { error: "Consent is required." });
    if ((d.tool === "swap" || d.tool === "head") ? !(isImage(d.face) && isImage(d.target)) : !isImage(d.image))
      return json(400, { error: "Send valid JPG, PNG or WebP images under the size limit." });
    if (d.tool === "edit" && !(typeof d.prompt === "string" && d.prompt.trim() && d.prompt.length < 500))
      return json(400, { error: "Write a short prompt." });

    // Find the model's latest version, then start the job.
    const m = await fetch(`${API}/models/${tool.model}`, { headers: headers() });
    const meta = await m.json();
    if (!m.ok) return json(502, { error: "Model not found: " + tool.model });
    const body = { input: tool.input(d) };
    const url = meta.latest_version
      ? `${API}/predictions`
      : `${API}/models/${tool.model}/predictions`;
    if (meta.latest_version) body.version = meta.latest_version.id;

    const r = await fetch(url, { method: "POST", headers: headers(), body: JSON.stringify(body) });
    const p = await r.json();
    if (!r.ok) return json(502, { error: p.detail || "Replicate rejected the job." });
    return json(200, { id: p.id });
  } catch (e) {
    return json(500, { error: "Something went wrong on the server." });
  }
};
