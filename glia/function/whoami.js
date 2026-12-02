// mesquite-spike-whoami: the Glia Function for spike S3.
//
// A GVA tool calls this through a GIG custom configuration. The function reports what it sees,
// so we learn whether a tool call can be tied back to the interaction the bridge created.
// It logs the report (read it with GET /functions/:id/logs) and returns it to the caller.
//
// Facts this relies on, verified on the Temenos function in another account:
//   - The GIG path arrives as request.path. request_path in the body may be empty.
//   - payload in the invocation body is a JSON string, so it is parsed here.
//   - GIG injects _request_metadata (account_id, engagement_id, bank_auth) and
//     _external_config into the payload.
//   - Any non-2xx response or uncaught throw becomes an opaque 502, so this always returns 200.
//
// Secrets: values under secret-looking keys are replaced by their type and length. That keeps
// the shape of bank_auth visible without logging its contents.

const SECRET_KEY = /token|secret|password|authorization|api_key|apikey|jwt|cookie|credential|bank_auth/i;

export async function onInvoke(request, env) {
  let invocation = {};
  try {
    invocation = await request.json();
  } catch (e) {
    invocation = { parse_error: String((e && e.message) || e) };
  }
  const payload = parsePayload(invocation.payload);
  const { _request_metadata: metadata, _external_config: externalConfig, ...body } = payload;

  const report = {
    at: new Date().toISOString(),
    path: request.path ?? invocation.request_path ?? null,
    query: request.queryParams ?? null,
    request_keys: Object.keys(request).filter((k) => typeof request[k] !== "function"),
    invocation_keys: Object.keys(invocation),
    payload_keys: Object.keys(payload),
    request_metadata: describe(metadata),
    external_config_ids: externalConfig && typeof externalConfig === "object" ? Object.keys(externalConfig) : [],
    env_keys: env && typeof env === "object" ? Object.keys(env) : [],
    body: describe(body),
  };

  console.log(JSON.stringify({ whoami: report }));
  return new Response(JSON.stringify({ whoami: report }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

function parsePayload(payload) {
  if (payload == null) return {};
  if (typeof payload === "string") {
    try {
      const parsed = JSON.parse(payload);
      return parsed && typeof parsed === "object" ? parsed : { value: parsed };
    } catch {
      return { unparsed: payload.slice(0, 200) };
    }
  }
  return typeof payload === "object" ? payload : { value: payload };
}

// Copies a value, replacing secret-looking fields with "<type>, <n> chars".
function describe(value, key = "") {
  if (value == null) return value ?? null;
  if (SECRET_KEY.test(key) && typeof value !== "object") return `[${typeof value}, ${String(value).length} chars]`;
  if (SECRET_KEY.test(key) && typeof value === "object") return { redacted_keys: Object.keys(value) };
  if (Array.isArray(value)) return value.map((v) => describe(v, key));
  if (typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, describe(v, k)]));
  }
  return value;
}
