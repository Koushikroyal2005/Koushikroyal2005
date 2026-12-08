import { readFile, writeFile, mkdir, mkdtemp, rename, rm } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { XMLValidator, XMLParser } from 'fast-xml-parser';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const sources = JSON.parse(await readFile(join(root, 'scripts/card-sources.json'), 'utf8'));
const assets = join(root, 'assets');
const errorText = /Something went wrong|Something unexpected happened|Repo(?:sitory)? not found|DEPLOYMENT_DISABLED|An unknown error occurred|API rate limit exceeded|Bad credentials|Could not resolve to|User not found|This account is suspended|Vercel Security Checkpoint|Error fetching|Error:|Service Unavailable|upstream connect error/i;

export function validate(svg) {
  if (typeof svg !== 'string' || !/<svg\b/.test(svg) || errorText.test(svg)) {
    throw new Error(`Not a non-error SVG: ${String(svg).replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').slice(0, 600)}`);
  }
  const valid = XMLValidator.validate(svg);
  if (valid !== true) throw new Error(`Invalid XML: ${valid.err.msg}`);
  const parsed = new XMLParser({ ignoreAttributes: false }).parse(svg);
  if (!parsed.svg || parsed.svg['@_xmlns'] !== 'http://www.w3.org/2000/svg') throw new Error('Missing SVG root/namespace');
  if (/<script\b|\bonload\s*=/i.test(svg)) throw new Error('Unexpected active content');
  return svg;
}

async function save(name, svg) {
  validate(svg);
  const target = join(assets, `${name}.svg`);
  const temporary = `${target}.tmp`;
  try {
    await writeFile(temporary, svg);
    await rename(temporary, target);
  } finally {
    await rm(temporary, { force: true });
  }
  console.log(`SUCCESS ${name}: validated and saved`);
}

async function fetchSvg(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(60000), headers: { 'User-Agent': 'profile-static-cards' } });
  const body = await response.text();
  if (response.status !== 200) throw new Error(`HTTP ${response.status}: ${body.slice(0, 300)}`);
  return validate(body);
}

async function main() {
  await mkdir(assets, { recursive: true });
  if (process.argv.includes('--validate-only')) {
    for (const name of Object.keys(sources)) {
      validate(await readFile(join(assets, `${name}.svg`), 'utf8'));
      console.log(`VALID ${name}`);
    }
    return;
  }
  if (!process.env.PAT_1) throw new Error('PAT_1 is required; use STATS_TOKEN or github.token in Actions');
  // Surface GitHub's actual authorization error instead of the renderer's generic
  // "Repository Not found" card. Never log tokens or request headers.
  const pin = new URL(sources['pin-oeguard']).searchParams;
  const probe = await fetch('https://api.github.com/graphql', {
    method: 'POST',
    signal: AbortSignal.timeout(30000),
    headers: { Authorization: `Bearer ${process.env.PAT_1}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      query: 'query($login:String!,$repo:String!){viewer{login} user(login:$login){repository(name:$repo){nameWithOwner isPrivate}}}',
      variables: { login: pin.get('username'), repo: pin.get('repo') },
    }),
  });
  const access = await probe.json();
  if (!probe.ok || !access.data?.user?.repository || access.errors?.length) {
    console.error('OEguard API access check:', JSON.stringify({ status: probe.status, viewer: access.data?.viewer?.login, errors: access.errors?.map(e => ({ type: e.type, message: e.message })), message: access.message }));
    throw new Error('OEguard API access check failed; all existing assets preserved');
  }
  console.log(`OEguard API access confirmed for ${access.data.viewer.login}`);
  const temporary = !process.env.CARD_RENDERER_DIR;
  const renderer = temporary ? join(await mkdtemp(join(tmpdir(), 'profile-cards-')), 'renderer') : resolve(process.env.CARD_RENDERER_DIR);
  let failures = 0;
  try {
    if (temporary) {
      execFileSync('git', ['clone', '--depth', '1', 'https://github.com/anuraghazra/github-readme-stats.git', renderer], { stdio: 'inherit' });
      execFileSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['ci', '--omit=dev', '--ignore-scripts'], { cwd: renderer, stdio: 'inherit', shell: process.platform === 'win32' });
    }
    const { default: axios } = await import(pathToFileURL(join(renderer, 'node_modules/axios/index.js')));
    // GitHub restricts the stargazers connection. The renderer only needs its
    // count, so request the scalar and restore the shape its handlers expect.
    axios.interceptors.request.use(config => {
      if (config.url === 'https://api.github.com/graphql' && config.data?.query) {
        config.data.query = config.data.query.replace(/\bstargazers\s*\{\s*totalCount\s*\}/g, 'stargazerCount');
      }
      return config;
    });
    axios.interceptors.response.use(response => {
      function restoreCounts(value) {
        if (!value || typeof value !== 'object') return;
        if (Number.isInteger(value.stargazerCount)) value.stargazers = { totalCount: value.stargazerCount };
        for (const child of Object.values(value)) restoreCounts(child);
      }
      restoreCounts(response.data?.data);
      const errors = response.data?.errors?.filter(e => !(e.type === 'NOT_FOUND' && e.path?.[0] === 'organization' && response.data?.data?.user));
      if (errors?.length) {
        console.error('Renderer GitHub API errors:', JSON.stringify(errors.map(e => ({ type: e.type, message: e.message, path: e.path }))));
      }
      return response;
    });
    // OEguard runs first: any failure stops the entire generation immediately.
    for (const [name, api] of [['pin-oeguard', 'pin'], ['pin-calorie', 'pin'], ['stats', 'index'], ['top-langs', 'top-langs']]) {
      try {
        const { default: handler } = await import(pathToFileURL(join(renderer, `api/${api}.js`)));
        let body;
        let status = 200;
        const response = {
          setHeader() {},
          status(code) { status = code; return this; },
          send(value) { body = value; return this; },
          end(value) { body = value; return this; },
        };
        await handler({ query: Object.fromEntries(new URL(sources[name]).searchParams) }, response);
        if (status !== 200) throw new Error(`Handler HTTP ${status}`);
        await save(name, body);
      } catch (error) {
        console.error(`FAILED ${name}: ${error.message}; existing asset preserved`);
        if (name === 'pin-oeguard') throw error;
        failures++;
      }
    }
    for (const name of ['streak', 'activity-graph']) {
      try {
        let svg;
        try {
          svg = await fetchSvg(sources[name]);
        } catch (error) {
          console.error(`${name} original endpoint failed: ${error.message}`);
          if (name !== 'activity-graph') throw error;
          // Maintained instance documented by Ashutosh00710/github-readme-activity-graph.
          // Preserve every original query parameter, including all colors.
          const alternate = new URL(sources[name]);
          alternate.hostname = 'github-readme-activity-graph.ashutosh-dwivedi0710.workers.dev';
          console.log(`Trying activity graph alternate: ${alternate.origin}`);
          svg = await fetchSvg(alternate);
        }
        await save(name, svg);
      } catch (error) {
        console.error(`FAILED ${name}: ${error.message}; existing asset preserved`);
        failures++;
      }
    }
  } finally {
    if (temporary) await rm(dirname(renderer), { recursive: true, force: true });
  }
  // Fail visibly in Actions; never publish a refresh unless all six cards succeed.
  if (failures) process.exitCode = 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => { console.error(`Generation stopped: ${error.message}`); process.exitCode = 1; });
}
