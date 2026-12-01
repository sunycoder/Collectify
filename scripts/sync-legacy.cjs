const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const {
  PUBLIC,
  LEGACY,
  client,
  verifyLatest,
  prune,
} = require("./retention.cjs");

async function sync() {
  if (process.env.GITHUB_REPOSITORY !== LEGACY)
    throw Error("Only run in the compatibility repository");
  const current = await verifyLatest(client(PUBLIC));
  const c = client(LEGACY);
  const releases = await c.list("/releases");
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "collectify-bridge-"));
  function gh(args) {
    return execFileSync("gh", args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  }
  function ensure(tag, title) {
    let r = releases.find((r) => r.tag_name === tag);
    if (!r) {
      gh([
        "release",
        "create",
        tag,
        "--repo",
        LEGACY,
        "--title",
        title,
        "--notes",
        "Collectify downloads",
        "--draft",
        "--latest=false",
      ]);
      r = { draft: true, assets: [] };
    }
    return r;
  }
  function upload(r, tag, name, data) {
    const a = r.assets.find((a) => a.name === name);
    const digest = "sha256:" + createHash("sha256").update(data).digest("hex");
    if (a) {
      if (a.digest !== digest || a.size !== data.length)
        throw Error("Existing compatibility asset differs: " + name);
      return;
    }
    if (!r.draft)
      throw Error("Do not modify a published compatibility release");
    const file = path.join(temp, name);
    fs.writeFileSync(file, data);
    gh(["release", "upload", tag, file, "--repo", LEGACY]);
  }
  try {
    for (const p of current.catalog.plugins) {
      const tag = `plugin-${p.id}-v${p.version}`;
      const name = `${p.id}-${p.version}.collectify-plugin`;
      const r = ensure(tag, `${p.name} ${p.version}`);
      const prior = r.assets.find((a) => a.name === name);
      if (
        prior &&
        prior.digest === `sha256:${p.sha256}` &&
        prior.size === p.size
      ) {
        if (r.draft)
          gh([
            "release",
            "edit",
            tag,
            "--repo",
            LEGACY,
            "--draft=false",
            "--latest=false",
          ]);
        continue;
      }
      const response = await fetch(p.url, {
        signal: AbortSignal.timeout(120000),
      });
      if (!response.ok) throw Error("Cannot download " + p.id);
      const data = Buffer.from(await response.arrayBuffer());
      if (
        data.length !== p.size ||
        createHash("sha256").update(data).digest("hex") !== p.sha256
      )
        throw Error("Plugin bytes differ: " + p.id);
      upload(r, tag, name, data);
      if (r.draft)
        gh([
          "release",
          "edit",
          tag,
          "--repo",
          LEGACY,
          "--draft=false",
          "--latest=false",
        ]);
    }
    const tag = current.app.tag_name;
    const r = ensure(tag, "Collectify " + current.manifest.version);
    upload(
      r,
      tag,
      "collectify-update.json",
      Buffer.from(JSON.stringify(current.manifest, null, 2) + "\n"),
    );
    upload(r, tag, "SHA256SUMS.txt", Buffer.from(current.sums));
    const readme = `# Collectify\n\n当前版本：**${current.manifest.version}**\n\n[下载安装包](https://github.com/${PUBLIC}/releases/latest)\n\n此仓库保留旧版程序的更新入口。\n`;
    const files = [
      { path: "README.md", content: readme },
      {
        path: "plugins/catalog.json",
        content: JSON.stringify(current.catalog, null, 2) + "\n",
      },
    ];
    const head = (await c.api("/git/ref/heads/main")).object.sha;
    const parent = await c.api("/git/commits/" + head);
    const tree = await c.api("/git/trees", "POST", {
      base_tree: parent.tree.sha,
      tree: files.map((f) => ({ ...f, mode: "100644", type: "blob" })),
    });
    if (tree.sha !== parent.tree.sha) {
      const commit = await c.api("/git/commits", "POST", {
        message: "chore: 同步公开下载目录",
        tree: tree.sha,
        parents: [head],
      });
      await c.api("/git/refs/heads/main", "PATCH", {
        sha: commit.sha,
        force: false,
      });
    }
    if (r.draft)
      gh([
        "release",
        "edit",
        tag,
        "--repo",
        LEGACY,
        "--draft=false",
        "--latest",
      ]);
    // Check actual mirrored metadata and public downloads before removing older compatibility releases.
    const latest = await c.api("/releases/latest");
    if (latest.tag_name !== tag)
      throw Error("Compatibility latest version mismatch");
    for (const name of ["collectify-update.json", "SHA256SUMS.txt"]) {
      const asset = latest.assets.find((a) => a.name === name);
      if (!asset || asset.state !== "uploaded")
        throw Error("Missing compatibility metadata");
      const response = await fetch(asset.browser_download_url, {
        signal: AbortSignal.timeout(60000),
      });
      if (!response.ok) throw Error("Compatibility metadata unavailable");
      const bytes = Buffer.from(await response.arrayBuffer());
      if (
        "sha256:" + createHash("sha256").update(bytes).digest("hex") !==
        asset.digest
      )
        throw Error("Compatibility metadata digest mismatch");
    }
    for (const p of current.catalog.plugins) {
      const release = await c.api(
        "/releases/tags/" + encodeURIComponent(`plugin-${p.id}-v${p.version}`),
      );
      const asset = release.assets.find(
        (a) => a.name === `${p.id}-${p.version}.collectify-plugin`,
      );
      if (
        release.draft ||
        !asset ||
        asset.digest !== `sha256:${p.sha256}` ||
        asset.size !== p.size
      )
        throw Error("Compatibility plugin verification failed: " + p.id);
    }
    await prune(c, current);
    console.log("Compatibility catalog and latest releases synchronized");
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}
if (require.main === module)
  sync().catch((e) => {
    console.error(e.message);
    process.exitCode = 1;
  });
module.exports = { sync };
