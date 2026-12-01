const PUBLIC = "sunycoder/Collectify-releases";
const LEGACY = "sunycoder/Collectify";
const version = (text) => /^\d+\.\d+\.\d+$/.test(text);
function older(a, b) {
  if (!version(a) || !version(b)) return false;
  const x = a.split(".").map(Number),
    y = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] < y[i];
  return false;
}
// Only known stable release families are eligible. Never delete drafts, future versions or source tags.
function plan(releases, appTag, plugins) {
  if (!/^v\d+\.\d+\.\d+$/.test(appTag)) throw Error("Invalid app version");
  const current = new Map(plugins.map((p) => [p.id, p.version]));
  if (
    current.size !== plugins.length ||
    plugins.some((p) => !version(p.version))
  )
    throw Error("Invalid catalog");
  return releases.filter((r) => {
    if (r.draft || r.prerelease) return false;
    if (/^v\d+\.\d+\.\d+$/.test(r.tag_name))
      return older(r.tag_name.slice(1), appTag.slice(1));
    const m = /^plugin-(collectify\.[a-z0-9-]+)-v(\d+\.\d+\.\d+)$/.exec(
      r.tag_name,
    );
    return m && current.has(m[1]) && older(m[2], current.get(m[1]));
  });
}
function client(repo, token = process.env.GH_TOKEN, fetcher = fetch) {
  if (![PUBLIC, LEGACY].includes(repo))
    throw Error("Unexpected retention repository");
  const prefix = `https://api.github.com/repos/${repo}`;
  async function api(path, method = "GET", body) {
    const r = await fetcher(prefix + path, {
      method,
      redirect: "error",
      signal: AbortSignal.timeout(60000),
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (!r.ok) throw Error(`${method} ${repo}${path}: ${r.status}`);
    return r.status === 204 ? undefined : r.json();
  }
  async function list(path, key) {
    const rows = [];
    for (let page = 1; ; page++) {
      const result = await api(
        `${path}${path.includes("?") ? "&" : "?"}per_page=100&page=${page}`,
      );
      const batch = key ? result[key] : result;
      rows.push(...batch);
      if (batch.length < 100) return rows;
    }
  }
  return { api, list };
}
async function publicFile(url, range = false, json = false) {
  const u = new URL(url);
  if (
    u.origin !== "https://github.com" ||
    !u.pathname.startsWith(`/${PUBLIC}/releases/download/`)
  )
    throw Error("Unexpected asset URL");
  // Anonymous download: never forward an API/source token to the release CDN.
  const r = await fetch(url, {
    signal: AbortSignal.timeout(60000),
    headers: range ? { Range: "bytes=0-63" } : {},
  });
  if (!r.ok) throw Error(`Download unavailable (${r.status}): ${u.pathname}`);
  if (range) {
    await r.body?.cancel();
    return;
  }
  return json ? r.json() : r.text();
}
async function verifyLatest(c, read = publicFile) {
  const app = await c.api("/releases/latest");
  if (app.draft || app.prerelease) throw Error("Latest app is not stable");
  const manifestAsset = app.assets.find(
    (a) => a.name === "collectify-update.json",
  );
  const sumsAsset = app.assets.find((a) => a.name === "SHA256SUMS.txt");
  if (!manifestAsset || !sumsAsset) throw Error("Missing app metadata");
  const manifest = await read(manifestAsset.browser_download_url, false, true);
  const sums = await read(sumsAsset.browser_download_url);
  if (app.tag_name !== `v${manifest.version}` || manifest.files.length !== 5)
    throw Error("Incomplete platform manifest");
  const expected = new Set([
    `Collectify-${manifest.version}-windows-x64-setup.exe`,
    `Collectify-${manifest.version}-macos-arm64.dmg`,
    `Collectify-${manifest.version}-macos-x64.dmg`,
    `Collectify-${manifest.version}-linux-x86_64.AppImage`,
    `Collectify-${manifest.version}-linux-amd64.deb`,
  ]);
  for (const f of manifest.files) {
    const a = app.assets.find((a) => a.name === f.name);
    if (
      !expected.delete(f.name) ||
      !a ||
      a.state !== "uploaded" ||
      a.size !== f.size ||
      a.digest !== `sha256:${f.sha256}` ||
      a.browser_download_url !== f.url ||
      !sums.split(/\r?\n/).includes(`${f.sha256}  ${f.name}`)
    )
      throw Error("Installer verification failed: " + f.name);
    await read(f.url, true);
  }
  if (expected.size) throw Error("Missing platform installer");
  const file = await c.api("/contents/plugins/catalog.json?ref=main");
  const catalog = JSON.parse(
    Buffer.from(file.content, "base64").toString("utf8"),
  );
  if (!catalog.plugins?.length) throw Error("Empty plugin catalog");
  for (const p of catalog.plugins) {
    const tag = `plugin-${p.id}-v${p.version}`;
    const release = await c.api("/releases/tags/" + encodeURIComponent(tag));
    const name = `${p.id}-${p.version}.collectify-plugin`;
    const a = release.assets.find((a) => a.name === name);
    if (
      release.draft ||
      release.prerelease ||
      !a ||
      a.state !== "uploaded" ||
      a.size !== p.size ||
      a.digest !== `sha256:${p.sha256}` ||
      a.browser_download_url !== p.url
    )
      throw Error("Plugin verification failed: " + p.id);
    await read(p.url, true);
  }
  return { app, manifest, sums, catalog, catalogSha: file.sha };
}
async function prune(c, state) {
  const releases = await c.list("/releases");
  const removals = plan(releases, state.app.tag_name, state.catalog.plugins);
  // Verify the pointers again before deletion; a concurrently published catalog must not be pruned.
  if ((await c.api("/releases/latest")).tag_name !== state.app.tag_name)
    throw Error("Latest app changed; retry maintenance");
  if (
    (await c.api("/contents/plugins/catalog.json?ref=main")).sha !==
    state.catalogSha
  )
    throw Error("Plugin catalog changed; retry maintenance");
  for (const r of removals) {
    await c.api(`/releases/${r.id}`, "DELETE");
    console.log("Removed old release: " + r.tag_name);
  }
  return removals.length;
}
async function artifacts(c, runId, now = Date.now()) {
  if (runId && !/^\d+$/.test(String(runId))) throw Error("Invalid run ID");
  const rows = await c.list(
    runId ? `/actions/runs/${runId}/artifacts` : "/actions/artifacts",
    "artifacts",
  );
  let count = 0;
  for (const a of rows) {
    if (!runId && now - Date.parse(a.created_at) < 86400000) continue;
    const run = await c.api(`/actions/runs/${a.workflow_run.id}`);
    if (!runId && run.status !== "completed") continue;
    if (
      runId &&
      !["success"].includes(run.conclusion) &&
      run.status === "completed"
    )
      continue;
    // Current-run cleanup runs only after successful required jobs; other active runs are never touched.
    if (runId && String(a.workflow_run.id) !== String(runId))
      throw Error("Artifact run mismatch");
    await c.api(`/actions/artifacts/${a.id}`, "DELETE");
    count++;
  }
  console.log("Removed temporary artifacts: " + count);
  return count;
}
async function main() {
  const c = client(process.env.GITHUB_REPOSITORY);
  if (process.argv.includes("--artifacts"))
    return artifacts(c, process.env.CLEANUP_RUN_ID);
  const state = await verifyLatest(c);
  return prune(c, state);
}
if (require.main === module)
  main().catch((e) => {
    console.error(e.message);
    process.exitCode = 1;
  });
module.exports = {
  PUBLIC,
  LEGACY,
  older,
  plan,
  client,
  publicFile,
  verifyLatest,
  prune,
  artifacts,
};
