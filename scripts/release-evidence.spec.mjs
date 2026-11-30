import yaml from 'js-yaml';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

// Keep native recovery negative cases in the existing remote controls entrypoint.
import './ci-native-coverage.spec.mjs';

import {
    checkCovered,
    checkFingerprint,
    checkRequirements,
    jobRecipe,
    missingPlan,
    sharedInputFingerprint,
} from './ci-check-inputs.mjs';
import { classifyChanges } from './ci-impact.mjs';
import { frontendTestCommands, packageCommands } from './ci-run.mjs';
import {
    coversChanges,
    downloadEvidenceArtifact,
    evidenceLogLine,
    executedEvidence,
    findEvidence,
    findInputCoverage,
    frontendEvidencePlan,
    hasTrustedPullRequest,
    isTrustedRun,
    readNativeJobLog,
    requestGitHubApi,
    reusedSourceReferences,
    validateExecutedChecks,
    waitForCompleteInputCoverage,
} from './release-evidence.mjs';

test('fresh-build intent reaches routing, runner scope and the locked host scope', () => {
    const readWorkflow = name =>
        yaml.load(readFileSync(new URL(`../.github/workflows/${name}.yml`, import.meta.url), 'utf8'));
    const release = readWorkflow('production_release');
    const route = release.jobs.route.steps.find(step => step.id === 'route');
    assert.equal(route.env.FORCE_REBUILD, '${{ inputs.rebuild_runtime || false }}');
    assert.equal(release.jobs.frontend.with.force_rebuild, route.env.FORCE_REBUILD);
    assert.equal(
        readWorkflow('deploy_frontends').jobs.deploy.env.FORCE_REBUILD,
        '${{ inputs.force_rebuild }}',
    );
    const host = readFileSync(new URL('../deploy/deploy-frontends-from-s3.sh', import.meta.url), 'utf8');
    assert.match(host, /readonly force_rebuild="\$\{6:-false\}"/u);
    assert.match(host, /case "\$force_rebuild" in true\|false\)/u);
    assert.match(host, /FORCE_REBUILD="\$force_rebuild"/u);
});

test('release evidence readers can verify merged PR CI with read-only GitHub token access', () => {
    const readWorkflow = name =>
        yaml.load(readFileSync(new URL(`../.github/workflows/${name}.yml`, import.meta.url), 'utf8'));
    const release = readWorkflow('production_release');
    for (const job of ['route', 'checks', 'frontend', 'build']) {
        assert.equal(release.jobs[job].permissions['pull-requests'], 'read', job);
    }
    assert.equal(readWorkflow('build_and_test').jobs['detect-changes'].permissions['pull-requests'], 'read');
    for (const name of ['build_production_runtime', 'deploy_frontends', 'deploy_storefront_fast_lane']) {
        assert.equal(readWorkflow(name).permissions['pull-requests'], 'read', name);
    }
});

test('static evidence checks each app against its active pointer while retaining cumulative runtime safety', () => {
    const source = 'a'.repeat(40);
    const target = 'b'.repeat(40);
    const oldStore = 'packages/storefront/src/pages/search-page.tsx';
    const newStore = 'packages/storefront/src/styles/desktop-commerce.css';
    const oldAdmin = 'packages/next-admin/e2e/carousel/fixture.tsx';
    const hero = 'packages/storefront-content-plugin/src/shared/hero-scene.css';
    const controls = 'scripts/release-evidence.mjs';
    const cumulative = classifyChanges([oldStore, newStore, oldAdmin, hero, controls]);
    const scoped = frontendEvidencePlan(
        cumulative,
        { storefrontSha: source, adminSha: source, targetSha: target },
        () => [newStore, controls],
    );
    assert.deepEqual(scoped.files, [newStore, controls]);
    assert.deepEqual(scoped.frontends, ['next-admin', 'storefront']);
    assert.equal(scoped.controls, true);
    assert.equal(scoped.lane, 'frontend');
    const checks = checkRequirements(scoped, []);
    const frontend = checks.find(check => check.id === 'frontend:storefront');
    assert.deepEqual(frontend.files, [newStore]);
    assert.deepEqual(checks.find(check => check.id === 'frontend:next-admin').files, [newStore]);
    assert.ok(
        !checks.some(check => check.file === oldStore || check.file === oldAdmin || check.file === hero),
    );
    const editedAgain = frontendEvidencePlan(cumulative, { storefrontSha: source, targetSha: target }, () => [
        oldStore,
        newStore,
        hero,
    ]);
    assert.ok(editedAgain.files.includes(oldStore));
    assert.ok(editedAgain.files.includes(hero));
    assert.ok(editedAgain.files.includes(oldAdmin), 'missing app pointer keeps conservative coverage');
    for (const file of [
        'packages/core/src/api/auth.ts',
        'packages/dev-server/migrations/change.ts',
        'packages/storefront/vite.config.ts',
    ]) {
        const runtime = classifyChanges([...cumulative.files, file]);
        assert.equal(runtime.lane, 'runtime');
        assert.equal(
            frontendEvidencePlan(
                runtime,
                { storefrontSha: source, adminSha: source, targetSha: target },
                () => [],
            ),
            runtime,
        );
    }
    assert.equal(
        frontendEvidencePlan(cumulative, { storefrontSha: 'unknown', adminSha: 'unknown' }, () => []),
        cumulative,
    );
    assert.throws(() =>
        frontendEvidencePlan(cumulative, { storefrontSha: 'invalid', targetSha: target }, () => []),
    );
});

test('a current client still requires an older Admin preview to cover client CSS', () => {
    const source = 'a'.repeat(40);
    const oldAdmin = 'b'.repeat(40);
    const target = 'c'.repeat(40);
    const style = 'packages/storefront/src/styles/home-showcase.css';
    const plan = classifyChanges([style]);
    const scoped = frontendEvidencePlan(
        plan,
        { storefrontSha: source, adminSha: oldAdmin, targetSha: target },
        from => (from === source ? [] : [style]),
    );
    assert.deepEqual(scoped.frontends, ['next-admin']);
    assert.deepEqual(scoped.files, [style]);
    assert.deepEqual(
        checkRequirements(scoped, inputInventory).find(check => check.id === 'frontend:next-admin').files,
        [style],
    );
});

test('GitHub evidence reads retry transient HTTP and network failures without retrying client errors', () => {
    const delays = [];
    let calls = 0;
    const request = () => {
        calls++;
        if (calls === 1) throw Object.assign(new Error('gateway timeout'), { stderr: 'gh: HTTP 504' });
        return '{"ok":true}';
    };
    assert.deepEqual(
        requestGitHubApi('repos/owner/repo/pulls/7', request, delay => delays.push(delay)),
        {
            ok: true,
        },
    );
    assert.equal(calls, 2);
    assert.deepEqual(delays, [1000]);

    for (const stderr of ['gh: HTTP 403', 'gh: HTTP 404', 'bad JSON']) {
        let attempts = 0;
        assert.throws(() =>
            requestGitHubApi(
                'repos/owner/repo/pulls/7',
                () => {
                    attempts++;
                    throw Object.assign(new Error('request failed'), { stderr });
                },
                () => assert.fail('Client errors must not wait'),
            ),
        );
        assert.equal(attempts, 1);
    }
    let transientAttempts = 0;
    const transientDelays = [];
    assert.throws(() =>
        requestGitHubApi(
            'repos/owner/repo/pulls/7',
            () => {
                transientAttempts++;
                throw Object.assign(new Error('still unavailable'), { stderr: 'gh: HTTP 504' });
            },
            delay => transientDelays.push(delay),
        ),
    );
    assert.equal(transientAttempts, 3);
    assert.deepEqual(transientDelays, [1000, 2000]);

    let networkAttempts = 0;
    const networkDelays = [];
    assert.deepEqual(
        requestGitHubApi(
            'repos/owner/repo/actions/runs?status=completed&per_page=100',
            () => {
                networkAttempts++;
                if (networkAttempts < 3)
                    throw Object.assign(new Error('network unavailable'), {
                        stderr: 'Get "https://api.github.com": net/http: TLS handshake timeout',
                    });
                return '{"workflow_runs":[]}';
            },
            delay => networkDelays.push(delay),
        ),
        { workflow_runs: [] },
    );
    assert.equal(networkAttempts, 3);
    assert.deepEqual(networkDelays, [1000, 2000]);
});

test('GitHub evidence reads recognize the actual CLI HTTP status format and remain bounded', () => {
    for (const stderr of ['gh: Server Error (HTTP 502)', 'gh: Too Many Requests (HTTP 429)']) {
        let calls = 0;
        const delays = [];
        assert.deepEqual(
            requestGitHubApi(
                'repos/owner/repo/actions/runs',
                () => {
                    if (++calls === 1) throw Object.assign(new Error('temporarily unavailable'), { stderr });
                    return '{"workflow_runs":[]}';
                },
                delay => delays.push(delay),
            ),
            { workflow_runs: [] },
        );
        assert.equal(calls, 2);
        assert.deepEqual(delays, [1000]);
    }
    for (const stderr of ['gh: Forbidden (HTTP 403)', 'gh: Not Found (HTTP 404)']) {
        let calls = 0;
        assert.throws(() =>
            requestGitHubApi(
                'repos/owner/repo/actions/runs',
                () => {
                    calls++;
                    throw Object.assign(new Error('not authorized'), { stderr });
                },
                () => assert.fail('Client errors must not wait'),
            ),
        );
        assert.equal(calls, 1);
    }
    let persistentCalls = 0;
    const persistentDelays = [];
    assert.throws(() =>
        requestGitHubApi(
            'repos/owner/repo/actions/runs',
            () => {
                persistentCalls++;
                throw Object.assign(new Error('still unavailable'), {
                    stderr: 'gh: Server Error (HTTP 502)',
                });
            },
            delay => persistentDelays.push(delay),
        ),
    );
    assert.equal(persistentCalls, 3);
    assert.deepEqual(persistentDelays, [1000, 2000]);
});

test('evidence archives retry transient downloads and fail closed on client or persistent errors', () => {
    const delays = [];
    const archive = Buffer.from('trusted archive bytes');
    let attempts = 0;
    const result = downloadEvidenceArtifact(
        'owner/repo',
        42,
        (command, args, options) => {
            attempts++;
            assert.equal(command, 'gh');
            assert.deepEqual(args, ['api', 'repos/owner/repo/actions/artifacts/42/zip']);
            assert.equal(options.maxBuffer, 2 * 1024 * 1024);
            if (attempts < 3)
                throw Object.assign(new Error('network unavailable'), {
                    stderr: Buffer.from('gh: Server Error (HTTP 502)'),
                });
            return archive;
        },
        delay => delays.push(delay),
    );
    assert.equal(result, archive);
    assert.equal(attempts, 3);
    assert.deepEqual(delays, [1000, 2000]);

    for (const stderr of ['gh: HTTP 403', 'gh: HTTP 404', 'invalid archive']) {
        let calls = 0;
        assert.throws(() =>
            downloadEvidenceArtifact(
                'owner/repo',
                42,
                () => {
                    calls++;
                    throw Object.assign(new Error('download failed'), { stderr });
                },
                () => assert.fail('Client errors must not wait'),
            ),
        );
        assert.equal(calls, 1);
    }

    let persistentAttempts = 0;
    const persistentDelays = [];
    assert.throws(() =>
        downloadEvidenceArtifact(
            'owner/repo',
            42,
            () => {
                persistentAttempts++;
                throw Object.assign(new Error('still unavailable'), { stderr: 'gh: HTTP 503' });
            },
            delay => persistentDelays.push(delay),
        ),
    );
    assert.equal(persistentAttempts, 3);
    assert.deepEqual(persistentDelays, [1000, 2000]);
});

const ioTimeoutError = () =>
    Object.assign(new Error('GitHub native transport timed out'), {
        stderr: 'Get "https://api.github.com": dial tcp 20.205.243.168:443: i/o timeout',
    });
const legacyApiHelp = 'Flags:\n      --silent   Do not print the response body\n';
const nativeReadCases = [
    {
        name: 'metadata',
        args: ['api', 'repos/owner/repo/actions/runs/1/attempts/1'],
        response: '{"id":1}',
        expected: { id: 1 },
        read: (request, pause) =>
            requestGitHubApi('repos/owner/repo/actions/runs/1/attempts/1', request, pause),
    },
    {
        name: 'archive',
        args: ['api', 'repos/owner/repo/actions/artifacts/42/zip'],
        response: Buffer.from('trusted archive bytes'),
        expected: Buffer.from('trusted archive bytes'),
        read: (request, pause) => downloadEvidenceArtifact('owner/repo', 42, request, pause),
    },
    {
        name: 'native log',
        args: ['api', 'repos/owner/repo/actions/jobs/100/logs'],
        response: '[command]/usr/bin/git log -1 --format=%H\nchecked-source\n',
        expected: '[command]/usr/bin/git log -1 --format=%H\nchecked-source\n',
        read: (request, pause) => readNativeJobLog('owner/repo', 100, request, pause),
    },
];

test('native metadata, archive and log readers retry actual i/o timeouts before returning successful data', () => {
    for (const reader of nativeReadCases)
        for (const failures of [1, 2]) {
            let calls = 0;
            const delays = [];
            const result = reader.read(
                (command, args) => {
                    assert.equal(command, 'gh');
                    if (reader.name === 'native log' && args.join(' ') === 'api --help') return legacyApiHelp;
                    assert.deepEqual(args, reader.args);
                    if (++calls <= failures) {
                        const failure = ioTimeoutError();
                        if (failures === 2) failure.stderr = Buffer.from(failure.stderr);
                        throw failure;
                    }
                    return reader.response;
                },
                delay => delays.push(delay),
            );
            assert.deepEqual(result, reader.expected, reader.name);
            assert.equal(calls, failures + 1, reader.name);
            assert.deepEqual(delays, failures === 1 ? [1000] : [1000, 2000], reader.name);
        }
});

test('native metadata, archive and log readers stop after three i/o timeout attempts', () => {
    for (const reader of nativeReadCases) {
        const failure = ioTimeoutError();
        let calls = 0;
        const delays = [];
        assert.throws(
            () =>
                reader.read(
                    (command, args) => {
                        if (reader.name === 'native log' && args.join(' ') === 'api --help')
                            return legacyApiHelp;
                        calls++;
                        throw failure;
                    },
                    delay => delays.push(delay),
                ),
            error => error === failure,
            reader.name,
        );
        assert.equal(calls, 3, reader.name);
        assert.deepEqual(delays, [1000, 2000], reader.name);
    }
});

test('native logs do not retry missing evidence or non-network failures', () => {
    for (const stderr of ['gh: Not Found (HTTP 404)', 'invalid native log']) {
        const failure = Object.assign(new Error('Native log read failed'), { stderr });
        let calls = 0;
        assert.throws(
            () =>
                readNativeJobLog(
                    'owner/repo',
                    100,
                    (command, args) => {
                        if (args.join(' ') === 'api --help') return legacyApiHelp;
                        calls++;
                        throw failure;
                    },
                    () => assert.fail('A missing or malformed log must not wait'),
                ),
            error => error === failure,
        );
        assert.equal(calls, 1);
    }
});

test('native log capability detection is cached per request and captures unchanged log bytes on old and new CLIs', () => {
    const bytes = Buffer.from('\u001b[36;1mRun checked step\u001b[0m\n工作日志\n', 'utf8');
    for (const help of [
        legacyApiHelp,
        'Flags:\n      --allow-escape-sequences   Allow printing terminal escape sequences\n',
        'Flags:\n      --allow-escape-sequences[=true|false]   Allow printing terminal escape sequences\n',
    ]) {
        const supportsFlag = help !== legacyApiHelp;
        let helpReads = 0;
        const calls = [];
        const request = (command, args, options) => {
            assert.equal(command, 'gh');
            calls.push(args);
            if (args.join(' ') === 'api --help' || args[1].includes('/actions/jobs/')) {
                assert.deepEqual(options.stdio, ['ignore', 'pipe', 'pipe']);
                assert.equal(options.encoding, 'utf8');
                assert.equal(options.maxBuffer, 2 * 1024 * 1024);
            }
            if (args.join(' ') === 'api --help') {
                helpReads++;
                return help;
            }
            if (args[1].includes('/actions/jobs/')) {
                assert.deepEqual(args.slice(2), supportsFlag ? ['--allow-escape-sequences'] : []);
                return bytes.toString('utf8');
            }
            assert.ok(!args.includes('--allow-escape-sequences'), 'Only raw native logs opt into escapes');
            if (args[1].endsWith('/zip')) return Buffer.from('archive bytes');
            return '{"id":7}';
        };
        for (const jobId of [100, 101]) {
            const text = readNativeJobLog('owner/repo', jobId, request);
            assert.equal(text, bytes.toString('utf8'));
            assert.equal(
                createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex'),
                createHash('sha256').update(bytes).digest('hex'),
            );
        }
        assert.equal(helpReads, 1);
        assert.deepEqual(requestGitHubApi('repos/owner/repo/pulls/7', request), { id: 7 });
        assert.deepEqual(downloadEvidenceArtifact('owner/repo', 42, request), Buffer.from('archive bytes'));
        assert.equal(helpReads, 1);
        assert.deepEqual(
            calls.filter(args => args[1].includes('/actions/jobs/')).map(args => args[1]),
            ['repos/owner/repo/actions/jobs/100/logs', 'repos/owner/repo/actions/jobs/101/logs'],
        );
    }
});

test('native log capability detection ignores prose and similarly named flags', () => {
    for (const help of [
        'Examples:\n  $ gh api --allow-escape-sequences endpoint\n',
        'Use --allow-escape-sequences when this option is available.\n',
        'Flags:\n      --allow-escape-sequences-extra   A different option\n',
    ]) {
        const request = (command, args) => {
            if (args.join(' ') === 'api --help') return help;
            assert.deepEqual(args, ['api', 'repos/owner/repo/actions/jobs/100/logs']);
            return 'native log';
        };
        assert.equal(readNativeJobLog('owner/repo', 100, request), 'native log');
    }
});

test('failed native CLI capability probes propagate without a log read or cached fallback', () => {
    const failure = Object.assign(new Error('spawn gh ENOENT'), { code: 'ENOENT' });
    let calls = 0;
    const request = (command, args) => {
        calls++;
        assert.deepEqual(args, ['api', '--help']);
        throw failure;
    };
    for (let call = 0; call < 2; call++)
        assert.throws(
            () => readNativeJobLog('owner/repo', 100, request),
            error => error === failure,
        );
    assert.equal(calls, 2);
});

test('a previous PR does not cover additional undeployed backend changes', () => {
    const css = 'packages/storefront/src/style.css';
    const proof = { version: 1, files: [css], full: false };
    assert.equal(coversChanges(proof, [css, 'README.md']), true);
    assert.equal(coversChanges(proof, [css, 'packages/core/src/payment.ts']), false);
    assert.equal(coversChanges({ ...proof, full: true }, [css, 'packages/core/src/payment.ts']), true);
    assert.equal(coversChanges({ ...proof, version: 0 }, [css]), false);
});
test('failed, foreign, fork-triggered or unrelated workflows cannot authorize a deployment', () => {
    const run = {
        status: 'completed',
        conclusion: 'success',
        head_repository: { full_name: 'owner/repo' },
        event: 'pull_request',
        path: '.github/workflows/build_and_test.yml',
    };
    assert.equal(isTrustedRun(run, 'owner/repo'), true);
    for (const patch of [
        { conclusion: 'failure' },
        { status: 'in_progress' },
        { event: 'pull_request_target' },
        { path: '.github/workflows/other.yml' },
    ])
        assert.equal(isTrustedRun({ ...run, ...patch }, 'owner/repo'), false);
    assert.equal(isTrustedRun(run, 'other/repo'), false);
});
test('squash and merge commit shapes can reuse the same checked tree', async () => {
    const sha = 'a'.repeat(40);
    const head = 'b'.repeat(40);
    const tree = 'c'.repeat(40);
    const result = await findEvidence({
        repository: 'owner/repo',
        targetSha: sha,
        requiredFiles: [],
        api(endpoint) {
            if (endpoint.includes('/git/commits/')) return { tree: { sha: tree } };
            if (endpoint.includes('/artifacts?'))
                return { artifacts: [{ name: 'ci-evidence-42-1', id: 8, expired: false }] };
            if (endpoint.endsWith('/pulls/7'))
                return { head: { sha: head, repo: { full_name: 'owner/repo' } } };
            return {
                workflow_runs: [
                    {
                        id: 42,
                        run_attempt: 1,
                        status: 'completed',
                        conclusion: 'success',
                        head_sha: head,
                        head_repository: { full_name: 'owner/repo' },
                        event: 'pull_request',
                        path: '.github/workflows/build_and_test.yml',
                        pull_requests: [{ number: 7 }],
                    },
                ],
            };
        },
    });
    assert.equal(result.runId, 42);
});
test('scoped backend commands do not invoke the whole repository test script', () => {
    const plan = { full: false, packages: ['catalog'] };
    const inventory = [
        {
            directory: 'catalog',
            name: '@vendure/catalog',
            scripts: { build: 'tsc', test: 'vitest', e2e: 'vitest' },
        },
        { directory: 'icloud', name: 'icloud', scripts: { test: 'vitest' } },
    ];
    assert.deepEqual(packageCommands(plan, 'test', inventory), [
        ['bunx', 'lerna', 'run', 'test', '--scope', '@vendure/catalog'],
    ]);
    assert.ok(packageCommands(plan, 'build', inventory)[0].includes('--include-dependencies'));
    assert.deepEqual(packageCommands(plan, 'e2e', inventory), [
        ['bunx', 'lerna', 'run', 'e2e', '--scope', '@vendure/catalog', '--stream'],
    ]);
});

test('mixed frontend checks run the Node fixture separately from Vitest and exclude it from related checks', () => {
    const cwd = fileURLToPath(new URL('../packages/storefront/', import.meta.url));
    const fixture = join(cwd, 'e2e/client-loading/preview-server.spec.mjs');
    const unit = join(cwd, 'src/api/catalog.spec.ts');
    const source = join(cwd, 'e2e/client-loading/preview-server.mjs');
    assert.deepEqual(frontendTestCommands([fixture, unit], [source], cwd), [
        ['node', '--test', fixture],
        ['bunx', 'vitest', 'run', '--maxWorkers=1', unit],
        [
            'bunx',
            'vitest',
            'related',
            '--run',
            '--passWithNoTests',
            '--maxWorkers=1',
            '--exclude',
            'e2e/client-loading/preview-server.spec.mjs',
            source,
        ],
    ]);
});

test('Vitest-only frontend checks retain their existing runner', () => {
    const cwd = fileURLToPath(new URL('../packages/storefront/', import.meta.url));
    const unit = join(cwd, 'src/api/catalog.spec.ts');
    assert.deepEqual(frontendTestCommands([unit], [], cwd), [
        ['bunx', 'vitest', 'run', '--maxWorkers=1', unit],
    ]);
});

test('a same-tree fork or unproven superseded PR head cannot supply trusted release evidence', () => {
    const run = { event: 'pull_request', head_sha: 'a'.repeat(40), pull_requests: [{ number: 1 }] };
    const api = (repository, sha) => () => ({ head: { repo: { full_name: repository }, sha } });
    assert.equal(hasTrustedPullRequest(run, 'owner/repo', api('owner/repo', run.head_sha)), true);
    assert.equal(hasTrustedPullRequest(run, 'owner/repo', api('fork/repo', run.head_sha)), false);
    assert.equal(hasTrustedPullRequest(run, 'owner/repo', api('owner/repo', 'b'.repeat(40))), false);
    assert.equal(
        hasTrustedPullRequest({ ...run, pull_requests: [] }, 'owner/repo', () => []),
        false,
    );
});

test('merged PRs with empty Actions associations resolve through the exact commit without trusting forks', () => {
    const run = { event: 'pull_request', head_sha: 'a'.repeat(40), pull_requests: [] };
    const calls = [];
    const api = endpoint => {
        calls.push(endpoint);
        if (endpoint === `repos/owner/repo/commits/${run.head_sha}/pulls?per_page=100`)
            return [{ number: 1 }, { number: 2 }, { number: 3 }];
        if (endpoint.endsWith('/pulls/1'))
            return { head: { sha: run.head_sha, repo: { full_name: 'fork/repo' } } };
        if (endpoint.endsWith('/pulls/2'))
            return { head: { sha: 'b'.repeat(40), repo: { full_name: 'owner/repo' } } };
        if (endpoint.endsWith('/pulls/3'))
            return { head: { sha: run.head_sha, repo: { full_name: 'owner/repo' } } };
        assert.fail(endpoint);
    };
    assert.equal(hasTrustedPullRequest(run, 'owner/repo', api), true);
    assert.equal(calls.length, 4);
    assert.equal(
        hasTrustedPullRequest(run, 'owner/repo', endpoint =>
            endpoint.includes('/commits/')
                ? [{ number: 1 }]
                : { head: { sha: run.head_sha, repo: { full_name: 'fork/repo' } } },
        ),
        false,
    );
});

test('successful ancestor CI requires immutable PR association and exact GitHub merge-base proof', () => {
    const old = 'a'.repeat(40);
    const next = 'b'.repeat(40);
    const run = { event: 'pull_request', head_sha: old, pull_requests: [{ number: 1 }] };
    const api =
        (comparison, associated = [{ number: 1 }]) =>
        endpoint => {
            if (endpoint.endsWith('/pulls/1'))
                return { head: { repo: { full_name: 'owner/repo' }, sha: next } };
            if (endpoint.includes('/commits/')) return associated;
            if (endpoint.includes('/compare/')) return comparison;
            assert.fail(endpoint);
        };
    const proof = { status: 'ahead', base_commit: { sha: old }, merge_base_commit: { sha: old } };
    assert.equal(hasTrustedPullRequest(run, 'owner/repo', api(proof)), true);
    assert.equal(hasTrustedPullRequest(run, 'owner/repo', api(proof, [])), false);
    for (const invalid of [
        { ...proof, status: 'diverged' },
        { ...proof, base_commit: { sha: next } },
        { ...proof, merge_base_commit: { sha: next } },
    ])
        assert.equal(hasTrustedPullRequest(run, 'owner/repo', api(invalid)), false);
});

test('frontend runner uses the test environment and stops before build when related tests fail', t => {
    const root = mkdtempSync(join(tmpdir(), 'scoped-frontend-command-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const bin = join(root, 'bin');
    const app = join(root, 'packages', 'storefront');
    mkdirSync(bin);
    mkdirSync(app, { recursive: true });
    writeFileSync(join(app, 'style.css'), 'body {}');
    const log = join(root, 'commands.txt');
    const stub =
        '#!/bin/sh\nprintf "%s|%s|%s\\n" "$NODE_ENV" "$PWD" "$*" >> "$CI_COMMAND_LOG"\n' +
        'if [ "$CI_TEST_FAIL" = true ] && [ "$1" = vitest ]; then exit 1; fi\n';
    for (const command of ['bun', 'bunx']) writeFileSync(join(bin, command), stub, { mode: 0o755 });
    const environment = {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        CI_COMMAND_LOG: log,
        CI_PLAN: JSON.stringify({ full: false, files: ['packages/storefront/style.css'] }),
        NODE_ENV: 'production',
    };
    const run = fail =>
        spawnSync(
            process.execPath,
            [fileURLToPath(new URL('./ci-run.mjs', import.meta.url)), 'frontend', 'storefront'],
            { cwd: root, env: { ...environment, CI_TEST_FAIL: String(fail) }, encoding: 'utf8' },
        );
    assert.equal(run(false).status, 0);
    const commands = readFileSync(log, 'utf8').trim().split('\n');
    assert.equal(commands.length, 2);
    assert.match(commands[0], /^test\|.*\|vitest related --run --passWithNoTests /u);
    assert.match(commands[1], /^production\|.*\|run build$/u);
    writeFileSync(log, '');
    assert.notEqual(run(true).status, 0);
    assert.equal(readFileSync(log, 'utf8').trim().split('\n').length, 1);
});

// Simulate the release that exposed repeated full runs: business checks pass, then only backup/CI controls change.
const inputInventory = [
    { directory: 'common', name: '@vendure/common' },
    {
        directory: 'core',
        name: '@vendure/core',
        dependencies: { '@vendure/common': '3' },
        scripts: { e2e: 'test' },
    },
    { directory: 'storefront', name: '@vendure/storefront' },
];
const sourceSha = 'a'.repeat(40);
const targetSha = 'b'.repeat(40);
const workflow = readFileSync(new URL('../.github/workflows/build_and_test.yml', import.meta.url), 'utf8');
const artifactWorkflow = workflow.replace(
    'node scripts/release-evidence.mjs write-log',
    'node scripts/release-evidence.mjs write',
);
function inputFixture(changes = {}) {
    const source = {
        'package.json': '{}',
        'bun.lock': 'lock',
        'packages/core/src/service.ts': 'business',
        'packages/common/src/index.ts': 'shared',
        'packages/storefront/src/a.ts': 'a',
        'packages/storefront/src/b.ts': 'b',
        'scripts/ci-impact.mjs': 'export function packageInventory() {\nreturn [];\n}',
        'scripts/ci-run.mjs': 'runner',
        'scripts/lint-check.mjs': 'lint',
        'deploy/systemd/backup.py': 'backup-v1',
        '.github/workflows/build_and_test.yml': artifactWorkflow,
    };
    const target = { ...source, ...changes };
    const data = { [sourceSha]: source, [targetSha]: target };
    return {
        source,
        target,
        reader: {
            entries: ref =>
                Object.entries(data[ref])
                    .filter(([, text]) => text !== null)
                    .sort(([a], [b]) => a.localeCompare(b))
                    .map(([path, text]) => ({
                        path,
                        metadata: createHash('sha256').update(text).digest('hex'),
                    })),
            text: (ref, path) => data[ref][path],
        },
    };
}
function coverageFixture({ targetProof = true, changes, mutateRun, mutateProof, expired = false } = {}) {
    const changedFiles = ['packages/core/src/service.ts', 'deploy/systemd/backup.py'];
    const plan = classifyChanges(changedFiles, inputInventory);
    const sourcePlan = classifyChanges(changedFiles, inputInventory, { full: true });
    const narrow = classifyChanges(['deploy/systemd/backup.py'], inputInventory);
    const runs = [
        { id: 2, head_sha: targetSha },
        { id: 1, head_sha: sourceSha },
    ]
        .filter(run => targetProof || run.id !== 2)
        .map(run => ({
            ...run,
            status: 'completed',
            conclusion: 'success',
            event: 'workflow_dispatch',
            path: '.github/workflows/build_and_test.yml',
            head_repository: { full_name: 'owner/repo' },
        }));
    if (mutateRun) runs.forEach(mutateRun);
    const proofs = {
        1: { ...sourcePlan, version: 1, sourceSha, tree: 'source-tree', runId: 1 },
        2: { ...narrow, version: 2, sourceSha: targetSha, tree: 'target-tree', runId: 2 },
    };
    if (mutateProof) Object.values(proofs).forEach(mutateProof);
    const api = endpoint => {
        const workflowMatch =
            /\/actions\/workflows\/([^/]+)\/runs\?status=completed&(?:created=[^&]+&)?per_page=(?:5|100)$/u.exec(
                endpoint,
            );
        if (workflowMatch)
            return {
                workflow_runs: runs.filter(run => run.path.endsWith(`/${workflowMatch[1]}`)),
            };
        if (endpoint.includes('/git/commits/'))
            return { tree: { sha: endpoint.endsWith(targetSha) ? 'target-tree' : 'source-tree' } };
        const artifacts = /\/actions\/runs\/(\d+)\/artifacts/u.exec(endpoint);
        if (artifacts)
            return { artifacts: [{ id: +artifacts[1], expired, name: `ci-evidence-${artifacts[1]}-1` }] };
        assert.fail(endpoint);
    };
    return {
        repository: 'owner/repo',
        targetSha,
        plan,
        inventory: inputInventory,
        api,
        proofReader: (_, id) => proofs[id],
        reader: inputFixture({ 'deploy/systemd/backup.py': 'backup-v2', ...changes }).reader,
    };
}

function gateLogFixture() {
    const fixture = coverageFixture();
    const repository = { full_name: fixture.repository, id: 9 };
    const { api, reader, proofReader } = fixture;
    const gate = {
        name: 'all-passed',
        id: 32,
        run_id: 2,
        run_attempt: 1,
        head_sha: targetSha,
        status: 'completed',
        conclusion: 'success',
        steps: [{ name: 'Record exact checked source and scope', conclusion: 'success' }],
    };
    const proof = { ...proofReader(fixture.repository, 2), runId: '2', runAttempt: '1' };
    const runFields = { repository, head_repository: repository, run_attempt: 1 };
    const metadata = {
        ...runFields,
        id: 2,
        head_sha: targetSha,
        event: 'workflow_dispatch',
        path: '.github/workflows/build_and_test.yml',
        status: 'completed',
        conclusion: 'success',
    };
    fixture.api = endpoint => {
        if (endpoint.endsWith('/2/attempts/1')) return metadata;
        if (endpoint.endsWith('/2/attempts/1/jobs?per_page=100')) return { total_count: 1, jobs: [gate] };
        assert.ok(!endpoint.includes('/runs/2/artifacts'), 'Unexpected GitHub artifact read');
        const data = api(endpoint);
        return data.workflow_runs
            ? {
                  workflow_runs: data.workflow_runs.map(run =>
                      run.id === 2 ? { ...run, ...runFields } : run,
                  ),
              }
            : data;
    };
    fixture.reader = {
        ...reader,
        text: (ref, path) =>
            ref === targetSha && path === metadata.path ? workflow : reader.text(ref, path),
    };
    fixture.nativeLogReader = (repo, job) => {
        assert.equal(repo, fixture.repository);
        assert.equal(job, gate.id);
        return '2026-11-14T04:00:00.0000000Z ' + evidenceLogLine(proof) + '\n';
    };
    return { fixture, proof, gate };
}

test('native CI gate establishes the exact target anchor with no GitHub artifact', async () => {
    const { fixture } = gateLogFixture();
    const result = await findInputCoverage(fixture);
    assert.deepEqual(result.anchor, { runId: 2, gateJobId: 32 });
    assert.deepEqual(result.missing, []);
    assert.deepEqual(
        reusedSourceReferences(result.reused).find(source => source.runId === 2),
        {
            kind: 'native-gate',
            runId: 2,
            sourceSha: targetSha,
            runAttempt: 1,
            gateJobId: 32,
            proofSha256: result.reused.find(check => check.runId === 2).proofSha256,
        },
    );
});

test('native CI gate rejects wrong run, attempt, commit, tree, writer or checksummed log contents', async () => {
    for (const edit of [
        ({ proof }) => {
            proof.runId = '9';
        },
        ({ proof }) => {
            proof.runAttempt = '2';
        },
        ({ proof }) => {
            proof.sourceSha = sourceSha;
        },
        ({ proof }) => {
            proof.tree = 'other-tree';
        },
        ({ gate }) => {
            gate.steps[0].conclusion = 'skipped';
        },
        ({ gate }) => {
            gate.run_attempt = 2;
        },
        ({ gate }) => {
            gate.conclusion = 'failure';
        },
        ({ fixture }) => {
            const read = fixture.nativeLogReader;
            fixture.nativeLogReader = (...args) => read(...args).replace('target-tree', 'other-tree');
        },
        ({ fixture }) => {
            const read = fixture.nativeLogReader;
            fixture.nativeLogReader = (...args) => read(...args) + read(...args);
        },
    ]) {
        const controls = gateLogFixture();
        edit(controls);
        const result = await findInputCoverage(controls.fixture);
        assert.equal(result.anchor, undefined);
        assert.ok(result.missing.length);
    }
});
test('recent workflow indexes recover exact CI proof omitted by cached historical indexes', async () => {
    const fixture = coverageFixture();
    const api = fixture.api;
    let recentReads = 0;
    fixture.api = endpoint => {
        if (endpoint.includes('/actions/workflows/') && endpoint.includes('/runs?')) {
            if (endpoint.includes('&created=')) {
                recentReads++;
                return api(endpoint);
            }
            return { workflow_runs: [] };
        }
        return api(endpoint);
    };
    const result = await findInputCoverage(fixture);
    assert.equal(recentReads, 3);
    assert.equal(result.anchor.runId, 2);
    assert.equal(result.missing.length, 0);
    assert.ok(result.reused.some(check => check.runId === 1));
});

function nativeRecoveryFixture({
    targetProof = false,
    changes,
    mutateJobs,
    missingLog = false,
    newQualityScopeComplete = false,
} = {}) {
    const baseSha = 'c'.repeat(40);
    const fixture = coverageFixture({
        targetProof,
        changes,
        mutateRun: run => {
            if (run.id !== 1) return;
            Object.assign(run, {
                conclusion: 'failure',
                run_attempt: 1,
                repository: { id: 9, full_name: 'owner/repo' },
            });
            run.head_repository.id = 9;
        },
    });
    const scope = classifyChanges(
        ['packages/core/src/service.ts', 'deploy/systemd/backup.py'],
        inputInventory,
    );
    if (newQualityScopeComplete) {
        const readProof = fixture.proofReader;
        fixture.proofReader = (repository, id) =>
            id === 2 ? { ...readProof(repository, id), lintFiles: scope.files } : readProof(repository, id);
    }
    const nativeRun = {
        id: 1,
        head_sha: sourceSha,
        run_attempt: 1,
        status: 'completed',
        conclusion: 'failure',
        event: 'workflow_dispatch',
        path: '.github/workflows/build_and_test.yml',
        repository: { id: 9, full_name: 'owner/repo' },
        head_repository: { id: 9, full_name: 'owner/repo' },
    };
    const jobs = [
        'detect changes',
        'build affected packages',
        'affected unit tests (22.x)',
        'e2e (mysql) (22.x)',
        'repository quality gates',
        'all-passed',
    ].map((name, index) => ({
        id: index + 100,
        name,
        run_id: 1,
        run_attempt: 1,
        head_sha: sourceSha,
        status: 'completed',
        conclusion: index < 4 ? 'success' : 'failure',
    }));
    mutateJobs?.(jobs);
    const oldReader = fixture.reader;
    fixture.reader = {
        ...oldReader,
        tree: ref => (ref === targetSha ? 'target-tree' : 'source-tree'),
        entries: ref =>
            ref === baseSha
                ? oldReader
                      .entries(sourceSha)
                      .map(entry =>
                          ['packages/core/src/service.ts', 'deploy/systemd/backup.py'].includes(entry.path)
                              ? { ...entry, metadata: 'original-base' }
                              : entry,
                      )
                : oldReader.entries(ref),
    };
    const oldApi = fixture.api;
    fixture.api = endpoint => {
        if (endpoint === 'repos/owner/repo/actions/runs/1/attempts/1') return nativeRun;
        if (endpoint === 'repos/owner/repo/actions/runs/1/attempts/1/jobs?per_page=100')
            return { total_count: jobs.length, jobs };
        if (endpoint === `repos/owner/repo/compare/${baseSha}...${sourceSha}`)
            return { status: 'ahead', base_commit: { sha: baseSha }, merge_base_commit: { sha: baseSha } };
        return oldApi(endpoint);
    };
    fixture.nativeLogReader = () => {
        if (missingLog)
            throw Object.assign(new Error('Native log unavailable'), {
                stderr: 'gh: Not Found (HTTP 404)',
            });
        return `[command]/usr/bin/git log -1 --format=%H\n${sourceSha}\n  BASE_SHA: ${baseSha}\n  FULL: false\n${JSON.stringify(scope, null, 2)}\n`;
    };
    return fixture;
}

test('failed ordinary CI retains only exact-input native success groups and can never anchor a release', async () => {
    const result = await findInputCoverage(nativeRecoveryFixture());
    assert.equal(result.anchor, undefined);
    assert.deepEqual(
        result.reused.map(item => item.check),
        ['backend:core'],
    );
    assert.equal(result.reused[0].evidenceKind, 'partial-native');
    assert.equal(result.reused[0].sourceRunConclusion, 'failure');
    assert.equal(result.reused[0].runAttempt, 1);
    assert.deepEqual(
        result.reused[0].nativeJobs.map(job => job.name),
        ['build affected packages', 'affected unit tests (22.x)', 'e2e (mysql) (22.x)'],
    );
    assert.ok(result.missing.some(check => check.kind === 'quality'));
    assert.ok(result.missing.some(check => check.kind === 'controls'));
});

test('a new successful source anchor plus native success coverage closes only the actually missing checks', async () => {
    const result = await findInputCoverage(
        nativeRecoveryFixture({ targetProof: true, newQualityScopeComplete: true }),
    );
    assert.equal(result.anchor.runId, 2);
    assert.deepEqual(result.missing, []);
    assert.ok(
        result.reused.some(item => item.evidenceKind === 'partial-native' && item.check === 'backend:core'),
    );
});

test('a new narrow successful gate cannot erase failed quality checks omitted from its executed scope', async () => {
    const result = await findInputCoverage(nativeRecoveryFixture({ targetProof: true }));
    assert.equal(result.anchor.runId, 2);
    assert.ok(result.missing.some(check => check.id === 'quality:packages/core/src/service.ts'));
    assert.ok(!result.reused.some(item => item.check === 'quality:packages/core/src/service.ts'));
});

test('a dependency fixture change keeps downstream native business checks missing', async () => {
    const fixture = nativeRecoveryFixture();
    const entries = fixture.reader.entries;
    fixture.reader.entries = ref => [
        ...entries(ref),
        {
            path: 'packages/common/src/helper.spec.ts',
            metadata: ref === targetSha ? 'fixed-typed-fixture' : 'original-typed-fixture',
        },
    ];
    const result = await findInputCoverage(fixture);
    assert.ok(result.missing.some(check => check.id === 'backend:core'));
    assert.ok(!result.reused.some(item => item.check === 'backend:core'));
});

test('native recovery rejects changed business input and changed execution recipes', async () => {
    for (const changes of [
        { 'packages/core/src/service.ts': 'changed-business' },
        {
            '.github/workflows/build_and_test.yml': workflow.replace(
                'Build and validate affected package output',
                'Changed execution step',
            ),
        },
    ]) {
        const result = await findInputCoverage(nativeRecoveryFixture({ changes }));
        assert.ok(result.missing.some(check => check.id === 'backend:core'));
        assert.ok(!result.reused.some(check => check.check === 'backend:core'));
    }
});

test('missing logs or failed native jobs never supply coverage or disrupt other valid proof', async () => {
    for (const fixture of [
        nativeRecoveryFixture({ targetProof: true, missingLog: true }),
        nativeRecoveryFixture({
            targetProof: true,
            mutateJobs: jobs => {
                jobs[2].conclusion = 'failure';
            },
        }),
    ]) {
        const result = await findInputCoverage(fixture);
        assert.equal(result.anchor.runId, 2);
        assert.ok(result.missing.some(check => check.id === 'backend:core'));
        assert.ok(!result.reused.some(item => item.check === 'backend:core'));
    }
});

test('exhausted native metadata, comparison or log transport aborts before scope planning and emission', async () => {
    const baseSha = 'c'.repeat(40);
    const stages = [
        { name: 'attempt metadata', endpoint: 'repos/owner/repo/actions/runs/1/attempts/1' },
        { name: 'source comparison', endpoint: `repos/owner/repo/compare/${baseSha}...${sourceSha}` },
        { name: 'scope log' },
    ];
    for (const stage of stages) {
        const fixture = nativeRecoveryFixture({ targetProof: true, newQualityScopeComplete: true });
        const failure = ioTimeoutError();
        let attempts = 0;
        const delays = [];
        const request = (command, args) => {
            if (args.join(' ') === 'api --help') return legacyApiHelp;
            attempts++;
            throw failure;
        };
        const pause = delay => delays.push(delay);
        if (stage.endpoint) {
            const nativeApi = fixture.api;
            fixture.api = endpoint =>
                endpoint === stage.endpoint
                    ? requestGitHubApi(endpoint, request, pause)
                    : nativeApi(endpoint);
        } else
            fixture.nativeLogReader = (repository, jobId) =>
                readNativeJobLog(repository, jobId, request, pause);
        let planned = false;
        let emitted = false;
        const pipeline = findInputCoverage(fixture)
            .then(coverage => {
                planned = true;
                return missingPlan(fixture.plan, coverage.missing);
            })
            .then(execution => {
                emitted = true;
                return execution;
            });
        await assert.rejects(pipeline, error => error === failure, stage.name);
        assert.equal(attempts, 3, stage.name);
        assert.deepEqual(delays, [1000, 2000], stage.name);
        assert.equal(planned, false, stage.name);
        assert.equal(emitted, false, stage.name);
    }
});

test('malformed API metadata aborts planning with a fixed safe error instead of rejecting the source proof', async () => {
    const fixture = nativeRecoveryFixture({ targetProof: true, newQualityScopeComplete: true });
    const nativeApi = fixture.api;
    const marker = 'INVALID_NATIVE_RESPONSE_BODY_MARKER';
    let calls = 0;
    fixture.api = endpoint =>
        endpoint === 'repos/owner/repo/actions/runs/1/attempts/1'
            ? requestGitHubApi(
                  endpoint,
                  () => {
                      calls++;
                      return `{"native": ${marker}}`;
                  },
                  () => assert.fail('Malformed API JSON must not retry'),
              )
            : nativeApi(endpoint);
    let planned = false;
    let emitted = false;
    const pipeline = findInputCoverage(fixture)
        .then(coverage => {
            planned = true;
            return missingPlan(fixture.plan, coverage.missing);
        })
        .then(execution => {
            emitted = true;
            return execution;
        });
    await assert.rejects(pipeline, error => {
        assert.equal(error.name, 'Error');
        assert.equal(error.message, 'GitHub API response is not valid JSON');
        assert.equal(error.cause, undefined);
        assert.ok(!String(error).includes(marker));
        return true;
    });
    assert.equal(calls, 1);
    assert.equal(planned, false);
    assert.equal(emitted, false);
});

test('native CLI protection, permission and process failures abort before planning or emitting a wider scope', async () => {
    const failures = [
        Object.assign(new Error('Output protection rejected the response'), {
            stderr: 'the response contains terminal escape sequences; pass --allow-escape-sequences to output it anyway',
        }),
        Object.assign(new Error('Native log permission denied'), { stderr: 'gh: Forbidden (HTTP 403)' }),
        Object.assign(new Error('Unsupported CLI option'), {
            stderr: 'unknown flag: --allow-escape-sequences',
        }),
        Object.assign(new Error('spawn gh ENOENT'), { code: 'ENOENT' }),
        new Error('Unexpected native process failure'),
    ];
    for (const failure of failures)
        for (const stage of ['metadata', 'log']) {
            const fixture = nativeRecoveryFixture({ targetProof: true, newQualityScopeComplete: true });
            let reads = 0;
            if (stage === 'metadata') {
                const nativeApi = fixture.api;
                fixture.api = endpoint => {
                    if (endpoint === 'repos/owner/repo/actions/runs/1/attempts/1') {
                        reads++;
                        throw failure;
                    }
                    return nativeApi(endpoint);
                };
            } else {
                const request = (command, args) => {
                    if (args.join(' ') === 'api --help') return legacyApiHelp;
                    reads++;
                    throw failure;
                };
                fixture.nativeLogReader = (repository, jobId) =>
                    readNativeJobLog(repository, jobId, request, () =>
                        assert.fail('Process errors do not retry'),
                    );
            }
            let planned = false;
            let emitted = false;
            const pipeline = findInputCoverage(fixture)
                .then(coverage => {
                    planned = true;
                    return missingPlan(fixture.plan, coverage.missing);
                })
                .then(execution => {
                    emitted = true;
                    return execution;
                });
            await assert.rejects(pipeline, error => error === failure, `${stage}: ${failure.message}`);
            assert.equal(reads, 1);
            assert.equal(planned, false);
            assert.equal(emitted, false);
        }
});

test('missing or malformed native evidence remains rejected while independent valid proof stays reusable', async () => {
    for (const stage of ['metadata 404', 'log 404', 'malformed log']) {
        const fixture = nativeRecoveryFixture({ targetProof: true, newQualityScopeComplete: true });
        const missing = Object.assign(new Error('Native evidence no longer exists'), {
            stderr: 'gh: Not Found (HTTP 404)',
        });
        if (stage === 'metadata 404') {
            const nativeApi = fixture.api;
            fixture.api = endpoint => {
                if (endpoint === 'repos/owner/repo/actions/runs/1/attempts/1') throw missing;
                return nativeApi(endpoint);
            };
        } else if (stage === 'log 404')
            fixture.nativeLogReader = () => {
                throw missing;
            };
        else fixture.nativeLogReader = () => 'malformed native scope log';
        const result = await findInputCoverage(fixture);
        assert.equal(result.anchor.runId, 2, stage);
        assert.ok(
            result.reused.some(check => check.runId === 2),
            stage,
        );
        assert.ok(!result.reused.some(check => check.runId === 1), stage);
        assert.ok(
            result.missing.some(check => check.id === 'backend:core'),
            stage,
        );
        assert.ok(
            result.nativeRejected.some(run => run.runId === 1),
            stage,
        );
        assert.deepEqual(
            result.nativeRejected.find(run => run.runId === 1),
            {
                runId: 1,
                reason:
                    stage === 'malformed log'
                        ? 'Native proof structure is invalid'
                        : 'Native proof is unavailable (404)',
            },
        );
    }
});

test('bounded history reads keep unavailable proof missing instead of authorizing deployment', async () => {
    const fixture = coverageFixture();
    const api = fixture.api;
    let reads = 0;
    fixture.api = endpoint => {
        if (endpoint.includes('/actions/workflows/')) {
            assert.match(endpoint, /per_page=(?:5|100)$/u);
            assert.equal(endpoint.endsWith('per_page=5'), endpoint.includes('&created='));
            reads++;
            return { workflow_runs: [] };
        }
        return api(endpoint);
    };
    const result = await findInputCoverage(fixture);
    assert.equal(reads, 6);
    assert.equal(result.anchor, undefined);
    assert.deepEqual(result.reused, []);
    assert.deepEqual(
        result.missing.map(check => check.id).sort(),
        checkRequirements(fixture.plan, fixture.inventory)
            .map(check => check.id)
            .sort(),
    );
});

test('bounded historical lookup retains verified native success beyond twenty failed or cancelled follow-ups', async () => {
    const fixture = nativeRecoveryFixture();
    const api = fixture.api;
    const newer = Array.from({ length: 25 }, (_, index) => ({
        id: 10 + index,
        status: 'completed',
        conclusion: 'cancelled',
        event: 'pull_request',
        path: '.github/workflows/build_and_test.yml',
        head_repository: { full_name: 'owner/repo' },
    }));
    const indexReads = [];
    fixture.api = endpoint => {
        if (endpoint.includes('/actions/workflows/') && endpoint.includes('/runs?')) {
            const response = api(endpoint);
            const limit = Number(/per_page=(\d+)$/u.exec(endpoint)[1]);
            assert.ok(limit === 5 || limit === 100);
            indexReads.push({ endpoint, limit });
            return {
                workflow_runs: endpoint.includes('/build_and_test.yml/')
                    ? [...newer, ...response.workflow_runs].slice(0, limit)
                    : response.workflow_runs,
            };
        }
        return api(endpoint);
    };
    const result = await findInputCoverage(fixture);
    assert.equal(indexReads.length, 6);
    assert.equal(indexReads.filter(read => read.limit === 5).length, 3);
    assert.equal(indexReads.filter(read => read.limit === 100).length, 3);
    assert.equal(result.anchor, undefined);
    assert.ok(result.reused.some(check => check.check === 'backend:core' && check.runId === 1));
    assert.ok(result.reused.every(check => check.runId === 1 && check.evidenceKind === 'partial-native'));
    assert.ok(result.missing.length > 0);
});

test('backup-only follow-up combines narrow target proof with older full business proof', async () => {
    const result = await findInputCoverage(coverageFixture());
    assert.equal(result.missing.length, 0);
    assert.equal(result.anchor.runId, 2);
    assert.equal(result.reused.find(item => item.check === 'backend:core').runId, 1);
    assert.equal(result.reused.find(item => item.check === 'controls').runId, 2);
});

function referencedCoverageFixture({ changes } = {}) {
    const proofs = new Map();
    const fixture = coverageFixture({ changes, mutateProof: proof => proofs.set(proof.runId, proof) });
    const reference = {
        kind: 'artifact',
        runId: 1,
        sourceSha,
        artifactId: 1,
        proofSha256: createHash('sha256')
            .update(JSON.stringify(proofs.get(1)))
            .digest('hex'),
    };
    proofs.get(2).sourceRefs = [reference];
    const run = {
        id: 1,
        head_sha: sourceSha,
        status: 'completed',
        conclusion: 'success',
        event: 'workflow_dispatch',
        path: '.github/workflows/build_and_test.yml',
        head_repository: { full_name: fixture.repository },
    };
    const requests = [];
    const api = fixture.api;
    fixture.api = endpoint => {
        requests.push(endpoint);
        if (endpoint.includes('/actions/workflows/'))
            return { workflow_runs: api(endpoint).workflow_runs.filter(item => item.id === 2) };
        if (endpoint === 'repos/owner/repo/actions/runs/1') return run;
        return api(endpoint);
    };
    return { fixture, proofs, reference, run, requests };
}

function addReferencedArtifactFallback({ fixture, proofs, run }) {
    const proof = { ...proofs.get(1), runId: 3 };
    proofs.set(3, proof);
    proofs.get(2).sourceRefs.push({
        kind: 'artifact',
        runId: 3,
        sourceSha: proof.sourceSha,
        artifactId: 3,
        proofSha256: createHash('sha256').update(JSON.stringify(proof)).digest('hex'),
    });
    const api = fixture.api;
    fixture.api = endpoint =>
        endpoint === 'repos/owner/repo/actions/runs/3'
            ? { ...run, id: 3, conclusion: 'success' }
            : api(endpoint);
    fixture.proofReader = (_repository, id) => proofs.get(id);
}

for (const unavailable of ['expired artifact', 'artifact download 404', 'run metadata 404']) {
    test(`a referenced ${unavailable} retains missing checks and permits independent native proof`, async () => {
        for (const fallback of [false, true]) {
            const sample = referencedCoverageFixture();
            const { fixture } = sample;
            if (fallback) addReferencedArtifactFallback(sample);
            const api = fixture.api;
            const proofReader = fixture.proofReader;
            const missing = () => {
                throw Object.assign(new Error('Native proof unavailable'), {
                    stderr: 'gh: Not Found (HTTP 404)',
                });
            };
            let unavailableReads = 0;
            fixture.api = endpoint => {
                if (unavailable === 'run metadata 404' && endpoint === 'repos/owner/repo/actions/runs/1') {
                    unavailableReads++;
                    return missing();
                }
                if (
                    unavailable === 'expired artifact' &&
                    endpoint === 'repos/owner/repo/actions/runs/1/artifacts?per_page=100'
                ) {
                    unavailableReads++;
                    return { artifacts: [{ id: 1, name: 'ci-evidence-1-1', expired: true }] };
                }
                return api(endpoint);
            };
            fixture.proofReader = (repository, id) => {
                if (unavailable === 'artifact download 404' && id === 1) {
                    unavailableReads++;
                    return missing();
                }
                assert.ok(unavailable !== 'expired artifact' || id !== 1);
                return proofReader(repository, id);
            };
            const result = await findInputCoverage(fixture);
            assert.equal(unavailableReads, 1);
            assert.equal(result.anchor.runId, 2);
            assert.ok(!result.reused.some(item => item.runId === 1));
            assert.equal(
                result.missing.some(item => item.id === 'backend:core'),
                !fallback,
            );
            assert.equal(
                result.reused.some(item => item.check === 'backend:core'),
                fallback,
            );
            if (fallback) {
                assert.deepEqual(result.missing, []);
                assert.equal(result.reused.find(item => item.check === 'backend:core').runId, 3);
            }
        }
    });
}

test('a referenced partial-native log 404 retains missing checks and permits independent native proof', async () => {
    for (const fallback of [false, true]) {
        const fixture = nativeRecoveryFixture({ targetProof: true });
        const initial = await findInputCoverage(fixture);
        const refs = reusedSourceReferences(
            initial.reused.filter(item => item.evidenceKind === 'partial-native'),
        );
        assert.equal(refs.length, 1);
        const api = fixture.api;
        const proofs = new Map([
            [1, fixture.proofReader(fixture.repository, 1)],
            [2, { ...fixture.proofReader(fixture.repository, 2), sourceRefs: refs }],
        ]);
        const run = api('repos/owner/repo/actions/runs/1/attempts/1');
        fixture.api = endpoint => {
            if (endpoint.includes('/actions/workflows/'))
                return { workflow_runs: api(endpoint).workflow_runs.filter(item => item.id !== 1) };
            if (endpoint === 'repos/owner/repo/actions/runs/1') return run;
            return api(endpoint);
        };
        fixture.proofReader = (_repository, id) => proofs.get(id);
        if (fallback) addReferencedArtifactFallback({ fixture, proofs, run });
        let logReads = 0;
        fixture.nativeLogReader = () => {
            logReads++;
            throw Object.assign(new Error('Native log unavailable'), {
                stderr: 'gh: Not Found (HTTP 404)',
            });
        };
        const result = await findInputCoverage(fixture);
        assert.equal(logReads, 1);
        assert.equal(result.anchor.runId, 2);
        assert.ok(!result.reused.some(item => item.runId === 1));
        assert.equal(
            result.missing.some(item => item.id === 'backend:core'),
            !fallback,
        );
        assert.equal(
            result.reused.some(item => item.check === 'backend:core'),
            fallback,
        );
        assert.deepEqual(result.nativeRejected, [{ runId: 1, reason: 'Native proof is unavailable (404)' }]);
        if (fallback) assert.deepEqual(result.missing, []);
    }
});

for (const resolution of ['native metadata', 'missing local tree']) {
    test(`a referenced source tree 404 after ${resolution} retains missing checks and permits independent proof`, async () => {
        for (const fallback of [false, true]) {
            const sample = referencedCoverageFixture();
            const { fixture, proofs, reference, run } = sample;
            if (fallback) addReferencedArtifactFallback(sample);
            const unavailableSha = 'd'.repeat(40);
            run.head_sha = unavailableSha;
            reference.sourceSha = unavailableSha;
            proofs.get(1).sourceSha = unavailableSha;
            reference.proofSha256 = createHash('sha256')
                .update(JSON.stringify(proofs.get(1)))
                .digest('hex');
            if (resolution === 'missing local tree')
                fixture.reader.tree = ref => {
                    if (ref === unavailableSha) throw new Error('Historical Git object is unavailable');
                    return ref === targetSha ? 'target-tree' : 'source-tree';
                };
            const api = fixture.api;
            let unavailableReads = 0;
            fixture.api = endpoint => {
                if (fallback && endpoint === 'repos/owner/repo/actions/runs/3')
                    return { ...api(endpoint), head_sha: sourceSha };
                if (endpoint === `repos/owner/repo/git/commits/${unavailableSha}`) {
                    unavailableReads++;
                    throw Object.assign(new Error('Historical commit unavailable'), {
                        stderr: 'gh: Not Found (HTTP 404)',
                    });
                }
                return api(endpoint);
            };
            const result = await findInputCoverage(fixture);
            assert.equal(unavailableReads, 1);
            assert.equal(result.anchor.runId, 2);
            assert.ok(!result.reused.some(item => item.runId === 1));
            assert.equal(
                result.missing.some(item => item.id === 'backend:core'),
                !fallback,
            );
            assert.equal(
                result.reused.some(item => item.check === 'backend:core' && item.runId === 3),
                fallback,
            );
            if (fallback) assert.deepEqual(result.missing, []);
        }
    });
}

test('source tree metadata rejects permission, transport and parse failures after local lookup fails', async () => {
    for (const failure of [403, 429, 500, 'invalid JSON']) {
        const { fixture } = referencedCoverageFixture();
        fixture.reader.tree = ref => {
            if (ref === sourceSha) throw new Error('Historical Git object is unavailable');
            return 'target-tree';
        };
        const error =
            failure === 'invalid JSON'
                ? new SyntaxError('Invalid native response')
                : Object.assign(new Error('Native request failed'), {
                      stderr: `gh: Request failed (HTTP ${failure})`,
                  });
        const api = fixture.api;
        fixture.api = endpoint => {
            if (endpoint === `repos/owner/repo/git/commits/${sourceSha}`) throw error;
            return api(endpoint);
        };
        await assert.rejects(findInputCoverage(fixture), thrown => thrown === error);
    }
});

test('reference metadata and proof reads reject permission, transport and parse failures', async () => {
    for (const stage of ['run metadata', 'artifact download']) {
        for (const failure of [403, 429, 500, 'invalid JSON']) {
            const { fixture } = referencedCoverageFixture();
            const error =
                failure === 'invalid JSON'
                    ? new SyntaxError('Invalid native response')
                    : Object.assign(new Error('Native request failed'), {
                          stderr: `gh: Request failed (HTTP ${failure})`,
                      });
            const api = fixture.api;
            const proofReader = fixture.proofReader;
            fixture.api = endpoint => {
                if (stage === 'run metadata' && endpoint === 'repos/owner/repo/actions/runs/1') throw error;
                return api(endpoint);
            };
            fixture.proofReader = (repository, id) => {
                if (stage === 'artifact download' && id === 1) throw error;
                return proofReader(repository, id);
            };
            await assert.rejects(findInputCoverage(fixture), thrown => thrown === error);
        }
    }
});

test('native evidence source references recover a real proof outside every discovery window', async () => {
    const { fixture, requests } = referencedCoverageFixture();
    const result = await findInputCoverage(fixture);
    assert.equal(result.anchor.runId, 2);
    assert.deepEqual(result.missing, []);
    assert.equal(result.reused.find(item => item.check === 'backend:core').runId, 1);
    const refs = reusedSourceReferences(result.reused.filter(item => item.runId === 1));
    assert.equal(refs.length, 1, 'each native source is transported once, not once per reused check');
    assert.equal(refs[0].artifactId, 1);
    assert.match(refs[0].proofSha256, /^[a-f0-9]{64}$/u);
    assert.ok(requests.includes('repos/owner/repo/actions/runs/1'));
    assert.ok(requests.includes('repos/owner/repo/actions/runs/1/artifacts?per_page=100'));
    assert.ok(!requests.some(endpoint => endpoint.includes('/compare/')), 'squashed PR heads may be reused');
});

test('a source reference only discovers proof and never bypasses changed input fingerprints', async () => {
    const { fixture } = referencedCoverageFixture({
        changes: { 'packages/core/src/service.ts': 'new input' },
    });
    const result = await findInputCoverage(fixture);
    assert.ok(result.missing.some(item => item.id === 'backend:core'));
    assert.ok(!result.reused.some(item => item.check === 'backend:core'));
});

test('source references reject foreign, failed, wrong-workflow and mismatched native run identities', async () => {
    for (const mutate of [
        run => {
            run.head_repository.full_name = 'foreign/repo';
        },
        run => {
            run.conclusion = 'failure';
        },
        run => {
            run.path = '.github/workflows/untrusted.yml';
        },
        run => {
            run.head_sha = 'f'.repeat(40);
        },
        run => {
            run.id = 3;
        },
    ]) {
        const { fixture, run } = referencedCoverageFixture();
        mutate(run);
        await assert.rejects(findInputCoverage(fixture), /Referenced (?:source|run)/u);
    }
});

test('source references bind the exact native artifact and its proof content', async () => {
    for (const mutate of [
        ({ reference }) => {
            reference.artifactId = 99;
        },
        ({ reference }) => {
            reference.proofSha256 = '0'.repeat(64);
        },
        ({ proofs }) => {
            proofs.get(1).runId = 99;
        },
        ({ proofs }) => {
            proofs.get(1).sourceSha = 'f'.repeat(40);
        },
        ({ proofs }) => {
            proofs.get(1).tree = 'different-tree';
        },
        ({ proofs }) => {
            proofs.get(1).packages = [];
        },
    ]) {
        const sample = referencedCoverageFixture();
        mutate(sample);
        await assert.rejects(findInputCoverage(sample.fixture), /Referenced (?:evidence|proof)/u);
    }
});

test('source references reject cycles, unbounded lists and opaque endpoint fields', async () => {
    for (const mutate of [
        ({ reference }) => {
            reference.runId = 2;
            reference.sourceSha = targetSha;
            reference.artifactId = 2;
        },
        ({ proofs, reference }) => {
            proofs.get(2).sourceRefs = Array.from({ length: 33 }, (_, i) => ({
                ...reference,
                runId: i + 10,
            }));
        },
        ({ reference }) => {
            reference.repository = 'foreign/repo';
        },
        ({ reference }) => {
            reference.runId = '../untrusted';
        },
    ]) {
        const sample = referencedCoverageFixture();
        mutate(sample);
        await assert.rejects(
            findInputCoverage(sample.fixture),
            /(?:Cyclic|Invalid|Unknown) evidence source/u,
        );
        assert.ok(!sample.requests.some(endpoint => endpoint.startsWith('repos/foreign/')));
    }
});

test('a narrow PR persists unchanged business origins before a broader production find skips checks and writing', async () => {
    const { fixture, proofs } = referencedCoverageFixture();
    delete proofs.get(2).sourceRefs;
    // First discovery still sees old native proof; the narrow PR itself requires no backend checks.
    const listed = fixture.api;
    fixture.api = endpoint =>
        endpoint.includes('/actions/workflows/build_and_test.yml/')
            ? {
                  workflow_runs: [
                      {
                          id: 2,
                          head_sha: targetSha,
                          status: 'completed',
                          conclusion: 'success',
                          event: 'workflow_dispatch',
                          path: '.github/workflows/build_and_test.yml',
                          head_repository: { full_name: 'owner/repo' },
                      },
                      {
                          id: 1,
                          head_sha: sourceSha,
                          status: 'completed',
                          conclusion: 'success',
                          event: 'workflow_dispatch',
                          path: '.github/workflows/build_and_test.yml',
                          head_repository: { full_name: 'owner/repo' },
                      },
                  ],
              }
            : listed(endpoint);
    const narrow = classifyChanges(['deploy/systemd/backup.py'], inputInventory);
    const prCoverage = await findInputCoverage({ ...fixture, plan: narrow, retainOrigins: true });
    assert.deepEqual(prCoverage.missing, []);
    assert.ok(!prCoverage.reused.some(item => item.check === 'backend:core'));
    assert.ok(prCoverage.origins.some(item => item.check === 'backend:core' && item.runId === 1));
    const execution = {
        ...missingPlan(narrow, prCoverage.missing),
        sourceRefs: reusedSourceReferences([...prCoverage.reused, ...prCoverage.origins]),
    };
    assert.deepEqual(checkRequirements(execution, inputInventory), []);
    const nativeArtifact = executedEvidence(
        execution,
        inputInventory,
        {},
        {
            tree: 'target-tree',
            sourceSha: targetSha,
            runId: 3,
        },
    );
    assert.deepEqual(nativeArtifact.packages, []);
    assert.ok(nativeArtifact.sourceRefs.some(ref => ref.runId === 1));
    proofs.set(3, nativeArtifact);
    fixture.proofReader = (_repository, id) => proofs.get(id);
    // Production has the cumulative backend scope, while every discovery index now contains only the new PR.
    const currentRun = {
        id: 3,
        head_sha: targetSha,
        status: 'completed',
        conclusion: 'success',
        event: 'workflow_dispatch',
        path: '.github/workflows/build_and_test.yml',
        head_repository: { full_name: 'owner/repo' },
    };
    fixture.api = endpoint => {
        if (endpoint.includes('/actions/workflows/'))
            return { workflow_runs: endpoint.includes('/build_and_test.yml/') ? [currentRun] : [] };
        if (endpoint === 'repos/owner/repo/actions/runs/2') return { ...currentRun, id: 2 };
        return listed(endpoint);
    };
    const production = await findInputCoverage(fixture);
    assert.deepEqual(production.missing, []);
    assert.equal(production.anchor.runId, 3);
    assert.equal(production.reused.find(item => item.check === 'backend:core').runId, 1);
    assert.equal(production.reused.find(item => item.check === 'controls').runId, 2);
    // find can reuse this anchor and skip production checks/write: the PR's actual writer already persisted the locators.
});

test('linked PR proof rejects foreign repositories and unproven head changes', async () => {
    for (const head of [
        { sha: 'f'.repeat(40), repo: { full_name: 'owner/repo' } },
        { sha: sourceSha, repo: { full_name: 'foreign/repo' } },
    ]) {
        const { fixture, run } = referencedCoverageFixture();
        run.event = 'pull_request';
        run.pull_requests = [{ number: 10 }];
        const api = fixture.api;
        fixture.api = endpoint =>
            endpoint === 'repos/owner/repo/pulls/10'
                ? { head }
                : endpoint.includes('/commits/') && endpoint.endsWith('/pulls?per_page=100')
                  ? []
                  : api(endpoint);
        await assert.rejects(findInputCoverage(fixture), /Referenced PR source is untrusted/u);
    }
});

test('a valid native artifact chain cannot exceed the bounded reference depth', async () => {
    const { fixture, proofs } = referencedCoverageFixture();
    let next;
    for (let id = 7; id >= 3; id--) {
        const proof = {
            ...proofs.get(id === 7 ? 1 : 2),
            sourceSha: String(id).repeat(40),
            tree: 'source-tree',
            runId: id,
        };
        if (next) proof.sourceRefs = [next];
        else delete proof.sourceRefs;
        proofs.set(id, proof);
        next = {
            kind: 'artifact',
            runId: id,
            sourceSha: proof.sourceSha,
            artifactId: id,
            proofSha256: createHash('sha256').update(JSON.stringify(proof)).digest('hex'),
        };
    }
    proofs.get(2).sourceRefs = [next];
    const api = fixture.api;
    fixture.api = endpoint => {
        const match = /\/actions\/runs\/(\d+)$/u.exec(endpoint);
        if (match && Number(match[1]) >= 3)
            return {
                id: Number(match[1]),
                head_sha: match[1].repeat(40),
                status: 'completed',
                conclusion: 'success',
                event: 'workflow_dispatch',
                path: '.github/workflows/build_and_test.yml',
                head_repository: { full_name: 'owner/repo' },
            };
        return api(endpoint);
    };
    const reader = fixture.reader;
    fixture.reader = {
        ...reader,
        entries: ref => reader.entries(/^[3-7]{40}$/u.test(ref) ? sourceSha : ref),
        text: (ref, path) => reader.text(/^[3-7]{40}$/u.test(ref) ? sourceSha : ref, path),
    };
    fixture.proofReader = (_repository, id) => proofs.get(id);
    await assert.rejects(findInputCoverage(fixture), /Evidence source reference depth exceeded/u);
});

test('window-external partial native references retain successful jobs and exact scope-log binding', async () => {
    const fixture = nativeRecoveryFixture({ targetProof: true });
    const initial = await findInputCoverage(fixture);
    const refs = reusedSourceReferences(
        initial.reused.filter(item => item.evidenceKind === 'partial-native'),
    );
    assert.equal(refs.length, 1);
    const oldApi = fixture.api;
    const oldProof = fixture.proofReader;
    fixture.api = endpoint => {
        if (endpoint.includes('/actions/workflows/'))
            return { workflow_runs: oldApi(endpoint).workflow_runs.filter(run => run.id !== 1) };
        if (endpoint === 'repos/owner/repo/actions/runs/1')
            return oldApi('repos/owner/repo/actions/runs/1/attempts/1');
        return oldApi(endpoint);
    };
    fixture.proofReader = (repo, id) =>
        id === 2 ? { ...oldProof(repo, id), sourceRefs: refs } : oldProof(repo, id);
    const recovered = await findInputCoverage(fixture);
    assert.ok(
        recovered.reused.some(
            item => item.check === 'backend:core' && item.evidenceKind === 'partial-native',
        ),
    );
    assert.ok(recovered.missing.some(item => item.id === 'quality:packages/core/src/service.ts'));
    refs[0].scopeLogSha256 = 'f'.repeat(64);
    await assert.rejects(findInputCoverage(fixture), /Native source reference differs/u);
});

test('different shared lock inputs reject historical checks before expensive per-file hashing while preserving architecture reuse', async () => {
    const fixture = coverageFixture({
        targetProof: false,
        changes: { 'bun.lock': 'reviewed patched lock' },
        mutateProof: proof => {
            proof.architecture = true;
        },
    });
    fixture.plan.architecture = true;
    fixture.plan.lintFiles = Array.from({ length: 400 }, (_, index) => `scripts/check-${index}.mjs`);
    let sourceEntries = 0;
    const entries = fixture.reader.entries;
    fixture.reader.entries = ref => {
        if (ref === sourceSha) sourceEntries++;
        return entries(ref);
    };
    const result = await findInputCoverage(fixture);
    assert.ok(result.missing.some(check => check.id === 'backend:core'));
    assert.equal(result.missing.filter(check => check.kind === 'quality').length, 400);
    assert.ok(result.reused.some(check => check.check === 'architecture'));
    assert.ok(sourceEntries <= 3, `Historical tree scanned ${sourceEntries} times`);
    assert.equal(result.anchor, undefined);
});

test('shared input prefilter includes additions, deletions and modes but leaves unrelated code to the full fingerprint', () => {
    for (const changes of [
        { 'bun.lock': 'new lock' },
        { 'patches/pkg.patch': 'reviewed patch' },
        { 'package.json': null },
        { '.github/actions/setup/action.yml': 'different setup' },
    ]) {
        const { reader: changedReader } = inputFixture(changes);
        assert.notEqual(
            sharedInputFingerprint(sourceSha, changedReader),
            sharedInputFingerprint(targetSha, changedReader),
        );
    }
    const { reader } = inputFixture({ 'packages/core/src/service.ts': 'changed business code' });
    assert.equal(sharedInputFingerprint(sourceSha, reader), sharedInputFingerprint(targetSha, reader));
    const check = { id: 'backend:core', kind: 'backend', packages: ['core'], flags: [], databases: [] };
    assert.notEqual(
        checkFingerprint(sourceSha, check, inputInventory, reader),
        checkFingerprint(targetSha, check, inputInventory, reader),
    );
    const entries = reader.entries;
    reader.entries = ref =>
        entries(ref).map(entry =>
            entry.path === 'package.json' && ref === targetSha
                ? { ...entry, metadata: `mode-changed:${entry.metadata}` }
                : entry,
        );
    assert.notEqual(sharedInputFingerprint(sourceSha, reader), sharedInputFingerprint(targetSha, reader));
});
test('without target proof only missing control and file checks run; business and MySQL are reused', async () => {
    const fixture = coverageFixture({ targetProof: false });
    const result = await findInputCoverage(fixture);
    const execution = missingPlan(fixture.plan, result.missing);
    assert.deepEqual(execution.packages, []);
    assert.deepEqual(execution.databases, []);
    assert.equal(execution.full, false);
    assert.equal(execution.controls, true);
    assert.deepEqual(execution.lintFiles, ['deploy/systemd/backup.py']);
    assert.deepEqual(execution.files, []);
    assert.deepEqual(execution.changedPackages, []);
    assert.equal(result.anchor, undefined);
});
test('missing plan transports only files consumed by missing checks', () => {
    const cumulative = classifyChanges(
        [
            'packages/core/src/service.ts',
            'packages/storefront/src/a.ts',
            'packages/storefront/src/b.ts',
            'deploy/systemd/backup.py',
        ],
        inputInventory,
    );
    const required = checkRequirements(cumulative, inputInventory);
    const execution = missingPlan(cumulative, [
        required.find(check => check.id === 'frontend:storefront'),
        required.find(check => check.id === 'quality:deploy/systemd/backup.py'),
        required.find(check => check.id === 'controls'),
    ]);

    assert.deepEqual(execution.files, ['packages/storefront/src/a.ts', 'packages/storefront/src/b.ts']);
    assert.deepEqual(execution.lintFiles, ['deploy/systemd/backup.py']);
    assert.deepEqual(execution.packages, []);
    assert.deepEqual(execution.frontends, ['storefront']);
    assert.deepEqual(execution.changedPackages, ['storefront']);
    assert.deepEqual(
        checkRequirements(execution, inputInventory).map(check => check.id),
        ['frontend:storefront', 'controls', 'quality:deploy/systemd/backup.py'],
    );
});
test('shared dependency, lockfile, test commands, global environment and deleted source invalidate affected checks', () => {
    const check = checkRequirements(
        classifyChanges(['packages/core/src/service.ts'], inputInventory),
        inputInventory,
    ).find(item => item.id === 'backend:core');
    for (const changes of [
        { 'packages/common/src/index.ts': 'shared-v2' },
        { 'bun.lock': 'new-lock' },
        { 'scripts/ci-run.mjs': 'new-runner' },
        { 'packages/core/src/service.ts': null },
        { '.github/workflows/build_and_test.yml': workflow.replace('CI: true', 'CI: false') },
        {
            '.github/workflows/build_and_test.yml': workflow.replace(
                'node scripts/ci-run.mjs build',
                'node scripts/ci-run.mjs test',
            ),
        },
    ]) {
        const { reader } = inputFixture(changes);
        assert.notEqual(
            checkFingerprint(sourceSha, check, inputInventory, reader),
            checkFingerprint(targetSha, check, inputInventory, reader),
            JSON.stringify(Object.keys(changes)),
        );
    }
});
test('architecture proof depends on budgeted files rather than every unrelated package edit', () => {
    const check = checkRequirements(
        classifyChanges(['packages/storefront/src/styles.css'], inputInventory),
        inputInventory,
    ).find(item => item.id === 'architecture');
    assert.ok(check);
    const unrelated = inputFixture({ 'packages/core/src/service.ts': 'new business code' }).reader;
    assert.equal(
        checkFingerprint(sourceSha, check, inputInventory, unrelated),
        checkFingerprint(targetSha, check, inputInventory, unrelated),
    );
    const budgeted = inputFixture({ 'packages/storefront/src/styles.css': 'new budgeted style' }).reader;
    assert.notEqual(
        checkFingerprint(sourceSha, check, inputInventory, budgeted),
        checkFingerprint(targetSha, check, inputInventory, budgeted),
    );
});
test('routing and job conditions alone do not invalidate unchanged business checks', () => {
    const routed = workflow.replace("if: needs.detect-changes.outputs.e2e_mysql == 'true'", 'if: false');
    assert.equal(jobRecipe(workflow, 'e2e-mysql'), jobRecipe(routed, 'e2e-mysql'));
    const { reader } = inputFixture({ '.github/workflows/build_and_test.yml': routed });
    const check = checkRequirements(
        classifyChanges(['packages/core/src/service.ts'], inputInventory),
        inputInventory,
    )[0];
    assert.equal(
        checkFingerprint(sourceSha, check, inputInventory, reader),
        checkFingerprint(targetSha, check, inputInventory, reader),
    );
});
test('failed, foreign, expired and mismatched proof cannot supply reused checks', async () => {
    for (const options of [
        {
            mutateRun: run => {
                run.conclusion = 'failure';
            },
        },
        {
            mutateRun: run => {
                run.head_repository.full_name = 'fork/repo';
            },
        },
        { expired: true },
        {
            mutateProof: proof => {
                proof.sourceSha = 'c'.repeat(40);
            },
        },
        {
            mutateProof: proof => {
                proof.runId = 99;
            },
        },
        {
            mutateProof: proof => {
                proof.tree = 'wrong';
            },
        },
    ]) {
        const result = await findInputCoverage(coverageFixture(options));
        assert.ok(result.missing.some(item => item.id === 'backend:core'));
        assert.equal(result.anchor, undefined);
    }
});
test('related frontend tests do not claim coverage of another undeployed file or a whole-package request', () => {
    const plan = classifyChanges(['packages/storefront/src/a.ts'], inputInventory);
    const proof = { ...plan, version: 2 };
    const other = checkRequirements(
        classifyChanges(['packages/storefront/src/b.ts'], inputInventory),
        inputInventory,
    )[0];
    assert.equal(checkCovered(proof, other, inputInventory), false);
    assert.equal(
        checkCovered(proof, { ...other, files: plan.files, wholePackage: true }, inputInventory),
        false,
    );
    assert.equal(checkCovered({ ...proof, full: true }, other, inputInventory), true);
});
test('the evidence writer rejects a skipped required job and never calls reused checks freshly passed', () => {
    const plan = classifyChanges(['packages/core/src/service.ts'], inputInventory);
    const results = {
        build: { result: 'success' },
        'unit-tests': { result: 'success' },
        'e2e-mysql': { result: 'skipped' },
        'quality-gates': { result: 'success' },
    };
    assert.throws(() => validateExecutedChecks(plan, inputInventory, results), /e2e-mysql did not pass/u);
    results['e2e-mysql'].result = 'success';
    assert.doesNotThrow(() => validateExecutedChecks(plan, inputInventory, results));
    const reused = missingPlan(plan, []);
    assert.deepEqual(checkRequirements(reused, inputInventory), []);
    assert.doesNotThrow(() => validateExecutedChecks(reused, inputInventory, {}));
});

test('historical input mismatches are rejected locally without per-run PR or artifact API lookups', async () => {
    const fixture = coverageFixture({
        targetProof: false,
        changes: { 'packages/core/src/service.ts': 'business-v2' },
        mutateRun: run => {
            run.event = 'pull_request';
            run.pull_requests = [{ number: 1 }];
        },
    });
    fixture.reader.tree = () => 'source-tree';
    const api = fixture.api;
    const calls = [];
    fixture.api = endpoint => {
        calls.push(endpoint);
        return api(endpoint);
    };
    const result = await findInputCoverage(fixture);
    assert.equal(result.reused.length, 0);
    assert.equal(calls.length, 7);
    assert.ok(calls.every(endpoint => !endpoint.includes('/pulls/') && !endpoint.includes('/artifacts')));
});

test('deployment control test changes do not invalidate dev-server business checks', () => {
    const { reader } = inputFixture({
        'packages/dev-server/scripts/production-runtime-audit.spec.mjs': 'updated scope assertions',
    });
    const check = {
        id: 'backend:dev-server',
        kind: 'backend',
        packages: ['dev-server'],
        databases: [],
        flags: [],
    };
    assert.equal(
        checkFingerprint(sourceSha, check, inputInventory, reader),
        checkFingerprint(targetSha, check, inputInventory, reader),
    );
    const controls = { id: 'controls', kind: 'controls', packages: [] };
    assert.notEqual(
        checkFingerprint(sourceSha, controls, inputInventory, reader),
        checkFingerprint(targetSha, controls, inputInventory, reader),
    );
});

test('runtime packaging repairs retain business proofs and invalidate every actual packaging gate', () => {
    const inventory = [...inputInventory, { directory: 'dev-server', name: 'dev-server' }];
    const businessChecks = [
        { id: 'backend:dev-server', kind: 'backend', packages: ['dev-server'], databases: [], flags: [] },
        { id: 'backend:translation', kind: 'backend', packages: [], databases: [], flags: ['translation'] },
        {
            id: 'backend:storefront',
            kind: 'backend',
            packages: [],
            databases: [],
            flags: ['storefrontIntegration'],
        },
        {
            id: 'quality:config',
            kind: 'quality',
            packages: ['dev-server'],
            file: 'packages/dev-server/dev-config.ts',
        },
    ];
    const controls = { id: 'controls', kind: 'controls', packages: [] };
    const dependencies = { id: 'dependencies', kind: 'dependencies', packages: [] };
    const changed = (check, reader) =>
        checkFingerprint(sourceSha, check, inventory, reader) !==
        checkFingerprint(targetSha, check, inventory, reader);
    for (const name of ['artifact', 'audit', 'verify']) {
        const file = `packages/dev-server/scripts/production-runtime-${name}.mjs`;
        const { reader } = inputFixture({ [file]: 'actual production packaging repair' });
        for (const check of businessChecks) assert.equal(changed(check, reader), false, check.id);
        assert.equal(changed(controls, reader), true, file);
        const lint = { id: `quality:${file}`, kind: 'quality', packages: ['dev-server'], file };
        assert.equal(changed(lint, reader), true, file);
        assert.equal(changed(dependencies, reader), name === 'audit', file);
    }
    for (const file of ['packages/dev-server/dev-config.ts', 'packages/dev-server/migrations/new.ts']) {
        const { reader } = inputFixture({ [file]: 'actual business dependency change' });
        for (const check of businessChecks) assert.equal(changed(check, reader), true, check.id);
    }
    for (const file of ['bun.lock', 'patches/braces@3.0.3.patch']) {
        const { reader } = inputFixture({ [file]: 'changed production dependency' });
        for (const check of businessChecks) assert.equal(changed(check, reader), true, check.id);
        assert.equal(changed(dependencies, reader), true, file);
        assert.equal(changed(controls, reader), true, file);
    }
});

test('promotion verifier fixture changes reuse codegen and typed business lint but still check the fixture', () => {
    const file = 'packages/dev-server/scripts/production-release-smoke.spec.mjs';
    const { reader } = inputFixture({ [file]: 'public entry needs no cookie' });
    for (const check of [
        { id: 'codegen', kind: 'codegen', packages: [] },
        {
            id: 'quality:service',
            kind: 'quality',
            packages: ['dev-server'],
            file: 'packages/dev-server/catalog-asset-access-strategy.ts',
        },
    ])
        assert.equal(
            checkFingerprint(sourceSha, check, inputInventory, reader),
            checkFingerprint(targetSha, check, inputInventory, reader),
            check.id,
        );
    const fixture = { id: `quality:${file}`, kind: 'quality', packages: ['dev-server'], file };
    assert.notEqual(
        checkFingerprint(sourceSha, fixture, inputInventory, reader),
        checkFingerprint(targetSha, fixture, inputInventory, reader),
    );
});

test('codegen invalidates its real schema, bootstrap, documents, generator and toolchain inputs', () => {
    const check = { id: 'codegen', kind: 'codegen', packages: [] };
    for (const file of [
        'packages/core/src/api/schema/admin-api/catalog.graphql',
        'packages/common/src/index.ts',
        'packages/admin-ui/src/lib/core/src/data/definitions/products.ts',
        'packages/admin-ui-plugin/src/plugin.ts',
        'scripts/codegen/download-introspection-schema.ts',
        '.github/workflows/codegen.yml',
        'bun.lock',
    ]) {
        const { reader } = inputFixture({ [file]: 'changed' });
        assert.notEqual(
            checkFingerprint(sourceSha, check, inputInventory, reader),
            checkFingerprint(targetSha, check, inputInventory, reader),
            file,
        );
    }
});

test('typed lint retains type dependencies while untyped mjs lint only follows its file and lint configuration', () => {
    const typed = {
        id: 'quality:typed',
        kind: 'quality',
        file: 'packages/core/src/service.ts',
        packages: ['core'],
    };
    const untyped = {
        id: 'quality:script',
        kind: 'quality',
        file: 'packages/core/scripts/check.mjs',
        packages: ['core'],
    };
    const { reader } = inputFixture({ 'packages/common/src/index.ts': 'changed type' });
    assert.notEqual(
        checkFingerprint(sourceSha, typed, inputInventory, reader),
        checkFingerprint(targetSha, typed, inputInventory, reader),
    );
    assert.equal(
        checkFingerprint(sourceSha, untyped, inputInventory, reader),
        checkFingerprint(targetSha, untyped, inputInventory, reader),
    );
    for (const path of ['.eslintrc.js', '.prettierrc', 'scripts/lint-check.mjs', untyped.file]) {
        const { reader: changedReader } = inputFixture({ [path]: 'changed' });
        assert.notEqual(
            checkFingerprint(sourceSha, untyped, inputInventory, changedReader),
            checkFingerprint(targetSha, untyped, inputInventory, changedReader),
            path,
        );
    }
});

test('a full frontend proof matches the build and unit jobs it actually executed', async () => {
    const fixture = coverageFixture({
        targetProof: false,
        changes: {
            '.github/workflows/build_and_test.yml': workflow.replace(
                'name: Check and build the affected frontend',
                'name: Updated related frontend route',
            ),
        },
    });
    fixture.plan = classifyChanges([...fixture.plan.files, 'packages/storefront/src/a.ts'], inputInventory);
    const result = await findInputCoverage(fixture);
    assert.ok(result.reused.some(check => check.check === 'frontend:storefront'));
    const narrow = coverageFixture({
        targetProof: false,
        changes: {
            '.github/workflows/build_and_test.yml': workflow.replace(
                'name: Check and build the affected frontend',
                'name: Updated related frontend route',
            ),
        },
        mutateProof: proof => {
            proof.full = false;
            proof.files.push('packages/storefront/src/a.ts');
        },
    });
    narrow.plan = fixture.plan;
    assert.ok((await findInputCoverage(narrow)).missing.some(check => check.id === 'frontend:storefront'));
});
test('a later deployment failure preserves v2 successful CI-stage evidence, never a failed CI gate', async () => {
    for (const conclusion of ['success', 'failure', 'skipped']) {
        const fixture = coverageFixture({
            mutateRun: run => {
                run.conclusion = 'failure';
                run.path = '.github/workflows/production_release.yml';
            },
            mutateProof: proof => {
                proof.version = 2;
            },
        });
        const api = fixture.api;
        fixture.api = endpoint =>
            endpoint.includes('/jobs?')
                ? { jobs: [{ name: 'validate missing checks once / all-passed', conclusion }] }
                : api(endpoint);
        const result = await findInputCoverage(fixture);
        assert.equal(result.missing.length === 0, conclusion === 'success');
    }
});

test('verification refreshes temporarily incomplete proof lists and still rejects persistent gaps', async () => {
    const missing = { anchor: { runId: 7 }, missing: [{ id: 'backend:dev-server' }] };
    const complete = { anchor: { runId: 7 }, missing: [] };
    const events = [];
    let reads = 0;
    const recovered = await waitForCompleteInputCoverage(
        () => {
            events.push('read');
            return ++reads === 1 ? missing : complete;
        },
        {
            delays: [1],
            pause: async delay => events.push(`pause:${delay}`),
            refresh: () => events.push('refresh'),
        },
    );
    assert.equal(recovered, complete);
    assert.deepEqual(events, ['read', 'pause:1', 'refresh', 'read']);

    let persistentReads = 0;
    const persistent = await waitForCompleteInputCoverage(
        () => {
            persistentReads++;
            return missing;
        },
        { delays: [1, 2], pause: async () => undefined, refresh: () => undefined },
    );
    assert.equal(persistent, missing);
    assert.equal(persistentReads, 3);
});

test('client styles invalidate both client and Admin preview input fingerprints', () => {
    const css = 'packages/storefront-content-plugin/src/shared/hero-scene.css';
    const { reader } = inputFixture({ [css]: 'marketing-cover' });
    const checks = checkRequirements(
        classifyChanges(['packages/storefront/src/a.ts'], inputInventory),
        inputInventory,
    );
    for (const component of ['storefront', 'next-admin']) {
        const check = checks.find(candidate => candidate.id === `frontend:${component}`);
        assert.notEqual(
            checkFingerprint(sourceSha, check, inputInventory, reader),
            checkFingerprint(targetSha, check, inputInventory, reader),
            component,
        );
    }
});

test('missing-check planning receives the same observed frontend revisions as release routing', () => {
    const release = yaml.load(
        readFileSync(new URL('../.github/workflows/production_release.yml', import.meta.url), 'utf8'),
    );
    const checks = yaml.load(
        readFileSync(new URL('../.github/workflows/build_and_test.yml', import.meta.url), 'utf8'),
    );
    const route = release.jobs.route.steps.find(
        step => step.name === 'Find successful checks for the exact content and required scope',
    );
    const planning = checks.jobs['detect-changes'].steps.find(
        step => step.name === 'Explain the affected checks',
    );
    for (const [input, variable, expected] of [
        ['storefront_sha', 'STOREFRONT_SHA', '${{ needs.preflight.outputs.storefront_sha }}'],
        ['admin_sha', 'ADMIN_SHA', '${{ needs.preflight.outputs.admin_sha }}'],
    ]) {
        assert.equal(release.jobs.checks.with[input], expected);
        assert.equal(release.jobs.checks.with[input], route.env[variable]);
        assert.deepEqual(checks.on.workflow_call.inputs[input], {
            required: false,
            type: 'string',
            default: '',
        });
        assert.equal(planning.env[variable], `\${{ inputs.${input} || '' }}`);
    }
});

test('multi-run evidence discovery tolerates more than 32 distinct valid references across separate runs', async () => {
    const { fixture, proofs, reference } = referencedCoverageFixture();
    const shaA = '1'.repeat(40);
    const shaB = '2'.repeat(40);
    const baseProof = proofs.get(2);
    const makeRun = (id, sha, refs) => {
        proofs.set(id, { ...baseProof, sourceSha: sha, tree: 'source-tree', runId: id, sourceRefs: refs });
        return {
            id,
            head_sha: sha,
            status: 'completed',
            conclusion: 'success',
            event: 'workflow_dispatch',
            path: '.github/workflows/build_and_test.yml',
            head_repository: { full_name: 'owner/repo' },
        };
    };
    const refsFor = offset =>
        Array.from({ length: 20 }, (_, index) => ({
            ...reference,
            runId: 100 + offset + index,
            artifactId: 100 + offset + index,
        }));
    const runA = makeRun(10, shaA, refsFor(0));
    const runB = makeRun(11, shaB, refsFor(20));
    const baseApi = fixture.api;
    const baseRuns = baseApi(
        'repos/owner/repo/actions/workflows/build_and_test.yml/runs?status=completed&per_page=100',
    ).workflow_runs;
    fixture.api = endpoint => {
        if (endpoint.includes('/actions/workflows/build_and_test.yml/'))
            return { workflow_runs: [runA, runB, ...baseRuns] };
        if (endpoint.includes('/actions/workflows/')) return { workflow_runs: [] };
        if (/\/actions\/runs\/1\d{2}$/u.test(endpoint)) {
            const id = Number(endpoint.split('/').pop());
            return {
                id,
                head_sha: sourceSha,
                status: 'completed',
                conclusion: 'success',
                event: 'workflow_dispatch',
                path: '.github/workflows/build_and_test.yml',
                head_repository: { full_name: 'owner/repo' },
            };
        }
        return baseApi(endpoint);
    };
    const baseReader = fixture.reader;
    fixture.reader = {
        ...baseReader,
        entries: ref => baseReader.entries(ref === shaA || ref === shaB ? targetSha : ref),
        text: (ref, filePath) => baseReader.text(ref === shaA || ref === shaB ? targetSha : ref, filePath),
    };
    fixture.proofReader = (_repository, id) => {
        if (id >= 100 && id < 200) throw Object.assign(new Error('404'), { stderr: 'gh: HTTP 404\n' });
        return proofs.get(id);
    };
    const result = await findInputCoverage(fixture);
    assert.deepEqual(result.missing, []);
});
