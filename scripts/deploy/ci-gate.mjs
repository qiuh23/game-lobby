import { appendFile, readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

export const REPOSITORY = 'qiuh23/game-lobby';
export const COMMIT_PATTERN = /^(?!0{40}$)[a-f0-9]{40}$/;
const positive = value => Number.isSafeInteger(value) && value > 0;

export function deploymentCandidate(run, repository, pull, mainSha, { allowForkPreview = false } = {}) {
  if (repository !== REPOSITORY || run?.name !== 'Checks' || run.path !== '.github/workflows/ci.yml' ||
      run.status !== 'completed' || run.conclusion !== 'success' || !positive(run.id) ||
      !COMMIT_PATTERN.test(run.head_sha ?? '') || run.repository?.full_name !== repository) return null;
  const ownHead = run.head_repository?.full_name === repository;
  if (ownHead && run.event === 'push' && run.head_branch === 'main' && run.head_sha === mainSha) {
    return { target: 'production', commit: run.head_sha, runId: run.id };
  }
  if (run.event === 'pull_request' && (ownHead || allowForkPreview) && run.head_repository?.full_name &&
      pull?.state === 'open' && pull.base?.ref === 'main' && pull.base.repo?.full_name === repository &&
      pull.head?.repo?.full_name === run.head_repository.full_name && pull.head.sha === run.head_sha &&
      positive(pull.number)) {
    return { target: 'preview', commit: run.head_sha, runId: run.id, prNumber: pull.number };
  }
  return null;
}

export function selectArtifact(artifacts, name, runId, commit, repositoryId, headRepositoryId = repositoryId) {
  const matches = artifacts.filter(item => item.name === name && item.expired === false &&
    item.workflow_run?.id === runId && item.workflow_run?.head_sha === commit &&
    item.workflow_run?.repository_id === repositoryId && item.workflow_run?.head_repository_id === headRepositoryId);
  if (matches.length !== 1 || !positive(matches[0].id) || !/^sha256:[a-f0-9]{64}$/.test(matches[0].digest ?? '')) {
    throw Error(`Expected one intact ${name} artifact from the verified Checks run.`);
  }
  return { id: matches[0].id, sha256: matches[0].digest.slice(7) };
}

export function githubClient(repository, token = process.env.GITHUB_TOKEN) {
  if (repository !== REPOSITORY || !token) throw Error('Missing trusted repository identity or GitHub token.');
  return async path => {
    const response = await fetch(`https://api.github.com/repos/${repository}${path}`, {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
      },
      redirect: 'error',
      signal: AbortSignal.timeout(20_000),
    });
    if (!response.ok) throw Error(`GitHub metadata request failed (${response.status}).`);
    return response.json();
  };
}

async function pullFor(run, get) {
  if (!COMMIT_PATTERN.test(run.head_sha ?? '')) return null;
  const hinted = run.pull_requests ?? [];
  const associated = hinted.length ? hinted : await get(`/commits/${run.head_sha}/pulls?per_page=100`);
  const numbers = new Set(associated.map(pull => pull.number).filter(positive));
  const matching = [];
  for (const number of numbers) {
    const pull = await get(`/pulls/${number}`);
    if (pull.state === 'open' && pull.head?.sha === run.head_sha &&
        pull.head.repo?.full_name === run.head_repository?.full_name &&
        pull.base?.ref === 'main' && pull.base.repo?.full_name === REPOSITORY) matching.push(pull);
  }
  return matching.length === 1 ? matching[0] : null;
}

export async function resolveDeployment(repository, runId, token = process.env.GITHUB_TOKEN,
  { allowForkPreview = false, actor } = {}) {
  if (!positive(runId)) throw Error('Missing verified Checks run ID.');
  const get = githubClient(repository, token);
  const [run, repo, ref, checks] = await Promise.all([
    get(`/actions/runs/${runId}`), get(''), get('/git/ref/heads/main'), get('/actions/workflows/ci.yml'),
  ]);
  if (repo.full_name !== REPOSITORY || !positive(repo.id) || !positive(checks.id) ||
      run.workflow_id !== checks.id || run.id !== runId || run.repository?.id !== repo.id ||
      !positive(run.head_repository?.id)) return null;
  if (allowForkPreview) {
    if (!actor) throw Error('Fork preview requires an explicit maintainer dispatch.');
    const permission = await get(`/collaborators/${encodeURIComponent(actor)}/permission`);
    if (!['admin', 'maintain', 'write'].includes(permission.permission)) {
      throw Error('Only a repository maintainer may approve a fork preview.');
    }
  }
  const main = ref.object.sha;
  const pull = run.event === 'pull_request' ? await pullFor(run, get) : null;
  const candidate = deploymentCandidate(run, repository, pull, main, { allowForkPreview });
  if (!candidate) return null;
  if (candidate.target === 'preview') {
    const recent = await get('/actions/workflows/ci.yml/runs?event=pull_request&status=success&per_page=100');
    for (const newer of recent.workflow_runs ?? []) {
      if (newer.id <= run.id || newer.head_repository?.full_name !== repository) continue;
      if (deploymentCandidate(newer, repository, await pullFor(newer, get), main)) return null;
    }
  }
  const listed = await get(`/actions/runs/${run.id}/artifacts?per_page=100`);
  if (listed.total_count > 100) throw Error('Expected a bounded set of Checks artifacts.');
  const artifacts = listed.artifacts ?? [];
  return {
    ...candidate, repository, repositoryId: repo.id,
    aliyun: selectArtifact(artifacts, `aliyun-${candidate.commit}`, run.id, candidate.commit, repo.id, run.head_repository.id),
    worker: selectArtifact(artifacts, `worker-${candidate.commit}`, run.id, candidate.commit, repo.id, run.head_repository.id),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const event = JSON.parse(await readFile(process.env.GITHUB_EVENT_PATH, 'utf8'));
  const runId = Number(process.env.CHECKS_RUN_ID || event.workflow_run?.id || event.inputs?.checks_run_id);
  const allowForkPreview = process.env.GITHUB_EVENT_NAME === 'workflow_dispatch' &&
    process.env.GITHUB_REF === 'refs/heads/main' &&
    [true, 'true'].includes(event.inputs?.allow_fork_preview);
  const release = await resolveDeployment(process.env.GITHUB_REPOSITORY, runId, process.env.GITHUB_TOKEN,
    { allowForkPreview, actor: process.env.GITHUB_ACTOR });
  if (release && process.env.EXPECTED_TARGET && (release.target !== process.env.EXPECTED_TARGET ||
      release.commit !== process.env.EXPECTED_COMMIT || String(release.prNumber ?? 0) !== process.env.EXPECTED_PR_NUMBER)) {
    throw Error('Queued deployment inputs differ from the trusted release selection.');
  }
  const values = release ? {
    deploy: true, target: release.target, commit: release.commit, run_id: release.runId,
    pr_number: release.prNumber ?? 0, worker_artifact_id: release.worker.id,
  } : { deploy: false };
  if (process.env.GITHUB_OUTPUT) {
    await appendFile(process.env.GITHUB_OUTPUT, Object.entries(values).map(([key, value]) => `${key}=${value}\n`).join(''));
  }
  if (release && process.env.RELEASE_RECORD) await writeFile(process.env.RELEASE_RECORD, JSON.stringify(release) + '\n', { mode: 0o600 });
  if (!release && process.env.GITHUB_STEP_SUMMARY) {
    await appendFile(process.env.GITHUB_STEP_SUMMARY, 'Deployment skipped because no current, eligible Checks run was selected.\n');
  }
}
