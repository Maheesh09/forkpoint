/**
 * Dependency parsing for the manifests the editor extension watches. A newly added
 * dependency or infrastructure service is a design decision, so the extension compares
 * snapshots of these files and asks about anything new.
 */
export const MANIFEST_GLOB = "**/{package.json,requirements*.txt,pyproject.toml,*.csproj,go.mod,Cargo.toml,docker-compose*.yml,docker-compose*.yaml,compose.yml,compose.yaml}";
export const MANIFEST_EXCLUDE = "**/{node_modules,.git,dist,build,out,bin,obj,target,.venv,venv,vendor}/**";
export function isManifest(fileName) {
    const base = fileName.split(/[\\/]/).pop() ?? "";
    return /^(package\.json|requirements.*\.txt|pyproject\.toml|.+\.csproj|go\.mod|Cargo\.toml|docker-compose.*\.ya?ml|compose\.ya?ml)$/i.test(base);
}
export function parseDependencies(fileName, content) {
    const base = (fileName.split(/[\\/]/).pop() ?? "").toLowerCase();
    let names = [];
    try {
        if (base === "package.json")
            names = fromPackageJson(content);
        else if (base.startsWith("requirements") && base.endsWith(".txt"))
            names = fromRequirements(content);
        else if (base === "pyproject.toml")
            names = fromPyproject(content);
        else if (base.endsWith(".csproj"))
            names = [...content.matchAll(/<PackageReference\s+[^>]*Include="([^"]+)"/gi)].map((m) => m[1]);
        else if (base === "go.mod")
            names = fromGoMod(content);
        else if (base === "cargo.toml")
            names = tomlTableKeys(content, /^\[(?:dev-|build-)?dependencies\]$/);
        else if (/^(docker-)?compose.*\.ya?ml$/.test(base))
            names = fromCompose(content);
    }
    catch {
        return []; // a half-written file is normal while someone is typing
    }
    return [...new Set(names.map((n) => n.trim()).filter(Boolean))];
}
function fromPackageJson(content) {
    const json = JSON.parse(content);
    return ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"].flatMap((k) => json[k] && typeof json[k] === "object" ? Object.keys(json[k]) : []);
}
function pyName(spec) {
    return spec.trim().replace(/^['"]|['"],?$/g, "").split(/[\s<>=!~;\[@]/)[0];
}
function fromRequirements(content) {
    return content
        .split(/\r?\n/)
        .map((l) => l.replace(/#.*/, "").trim())
        .filter((l) => l && !l.startsWith("-") && !l.includes("://"))
        .map(pyName);
}
function fromPyproject(content) {
    const names = [];
    const list = content.match(/^\s*dependencies\s*=\s*\[([\s\S]*?)\]/m);
    if (list)
        names.push(...[...list[1].matchAll(/["']([^"']+)["']/g)].map((m) => pyName(m[1])));
    names.push(...tomlTableKeys(content, /^\[tool\.poetry\.(?:dev-)?dependencies\]$/).filter((n) => n.toLowerCase() !== "python"));
    return names;
}
function tomlTableKeys(content, header) {
    const names = [];
    let inside = false;
    for (const raw of content.split(/\r?\n/)) {
        const line = raw.trim();
        if (line.startsWith("[")) {
            inside = header.test(line);
            continue;
        }
        const m = inside && line.match(/^([A-Za-z0-9_.-]+)\s*=/);
        if (m)
            names.push(m[1]);
    }
    return names;
}
function fromGoMod(content) {
    const names = [];
    let block = false;
    for (const raw of content.split(/\r?\n/)) {
        const line = raw.replace(/\/\/.*/, "").trim();
        if (/^require\s*\($/.test(line))
            block = true;
        else if (block && line === ")")
            block = false;
        else {
            const m = block ? line.match(/^(\S+)\s+v/) : line.match(/^require\s+(\S+)\s+v/);
            if (m)
                names.push(m[1].split("/").filter((p) => !/^v\d+$/.test(p)).pop());
        }
    }
    return names;
}
/** Service names and image names from a compose file: "cache" + "redis" for `cache: image: redis:7`. */
function fromCompose(content) {
    const names = [];
    let inServices = false;
    let serviceIndent = -1;
    for (const raw of content.split(/\r?\n/)) {
        if (!raw.trim() || raw.trim().startsWith("#"))
            continue;
        const indent = raw.length - raw.trimStart().length;
        const line = raw.trim();
        if (indent === 0) {
            inServices = line === "services:";
            serviceIndent = -1;
            continue;
        }
        if (!inServices)
            continue;
        if (serviceIndent === -1 && /^[\w.-]+:\s*$/.test(line))
            serviceIndent = indent;
        if (indent === serviceIndent && /^[\w.-]+:\s*$/.test(line))
            names.push(line.slice(0, -1));
        const image = line.match(/^image:\s*["']?([^"'\s]+)/);
        if (image)
            names.push(image[1].split("/").pop().split(/[:@]/)[0]);
    }
    return names;
}
/** Names present in `after` but not in `before`. */
export function addedDependencies(before, after) {
    const seen = new Set(before.map((n) => n.toLowerCase()));
    return after.filter((n) => !seen.has(n.toLowerCase()));
}
