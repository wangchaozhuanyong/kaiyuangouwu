import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
    chmodSync,
    chownSync,
    existsSync,
    linkSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    realpathSync,
    rmSync,
    statSync,
    symlinkSync,
    utimesSync,
    writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const repositoryRoot = fileURLToPath(new URL('../../../', import.meta.url));
const operations = require('../../../deploy/production-operations.cjs');
const orderErrorSummary = require('../../../deploy/production-order-error-summary.cjs');
const nodeCoreRetention = require('../../../deploy/systemd/vendure-node-core-retention.cjs');
const retention = require('../../../deploy/systemd/vendure-production-release-retention.cjs');
const sourceSha = 'a'.repeat(40);

void test('release preflight checks the real staging directory as the deployment user', () => {
    const repository = '/var/www/kaiyuangouwu';
    const inputs = {
        stat: () => ({ isDirectory: () => true }),
        readGit: args => {
            assert.deepEqual(args, ['rev-parse', '--show-toplevel']);
            return repository + '\n';
        },
        run: (binary, args) => {
            assert.equal(binary, 'sudo');
            assert.deepEqual(args.slice(0, 4), ['-n', '-H', '-u', 'ubuntu']);
            assert.equal(args.at(-1), repository);
            return { status: 0 };
        },
    };
    operations.verifyReleaseSourceCheckout(inputs);
    assert.throws(
        () => operations.verifyReleaseSourceCheckout({ ...inputs, run: () => ({ status: 1 }) }),
        /cannot stage controls/u,
    );
    assert.throws(
        () => operations.verifyReleaseSourceCheckout({ ...inputs, readGit: () => '/var/www/other' }),
        /approved repository root/u,
    );
});

void test('backup retention diagnosis only reads the installed gate and masks unknown reasons and stderr', () => {
    const calls = [];
    const secret = 'private-retention-fixture-never-forward';
    const report = operations.inspectFileBackupRetention({
        exists: () => true,
        run(binary, args) {
            calls.push([binary, ...args]);
            return args.length === 2
                ? { status: 0, stdout: JSON.stringify({ version: '3.10.12', rmtreeDirFd: false }) }
                : {
                      status: 1,
                      stderr: secret,
                      stdout: JSON.stringify({
                          status: 'blocked',
                          blocked: [{ reason: 'offsite-policy-unverified' }, { reason: secret }],
                          protected: ['one', 'two', 'three'],
                          residualCandidates: [],
                      }),
                  };
        },
    });
    assert.equal(report.status, 'blocked');
    assert.equal(report.pythonVersion, '3.10.12');
    assert.equal(report.safeRmtreeDirFd, false);
    assert.equal(report.keptCount, 3);
    assert.deepEqual(report.reasons, ['offsite-policy-unverified', 'unclassified-retention-blocker']);
    assert.equal(JSON.stringify(report).includes(secret), false);
    assert.deepEqual(calls[1].slice(0, 2), ['python3', '-c']);
    assert.deepEqual(calls[1].slice(3), ['/usr/local/sbin/vendure-file-backup-retention.py', '--dry-run']);
    assert.deepEqual(report.awsGetObjectFailureCounts, {});
});

void test('missing or malformed retention diagnostics never forward raw output', () => {
    assert.equal(operations.inspectFileBackupRetention({ exists: () => false }).status, 'unavailable');
    assert.equal(
        operations.inspectFileBackupRetention({
            exists: () => true,
            run: () => ({ status: 1, stdout: 'not-json', stderr: 'private-fixture' }),
        }).reason,
        'retention-diagnostic-invalid',
    );
});

void test('installed dry-run observer preserves actual Python failures and only returns AWS categories', () => {
    let observerArgs;
    const runtime = { status: 0, stdout: JSON.stringify({ version: '3.12.3', rmtreeDirFd: true }) };
    operations.inspectFileBackupRetention({
        exists: () => true,
        run(_binary, args, options) {
            if (args.length === 2) return runtime;
            observerArgs = args;
            assert.equal(options.env.PATH, process.env.PATH);
            assert.equal(options.env.PYTHONDONTWRITEBYTECODE, '1');
            return { status: 0, stdout: '{"status":"ok"}' };
        },
    });
    const secret = 'private-bucket-key-token-never-forward';
    const cases = [
        {
            category: 'AccessDenied',
            stderr: `An error occurred (AccessDenied) when calling the GetObject operation: ${secret}`,
            bytes: true,
        },
        {
            category: 'NoSuchVersion',
            stderr: `An error occurred (NoSuchVersion) when calling the GetObject operation: ${secret}`,
        },
        { category: 'credentials-unavailable', stderr: `Unable to locate credentials ${secret}` },
        { category: 'endpoint-unavailable', stderr: `Could not connect to the endpoint URL ${secret}` },
        { category: 'tls-validation-failed', stderr: `SSL validation failed ${secret}` },
        {
            category: 'unclassified-aws-error',
            stderr: `An error occurred (${secret}) when calling the GetObject operation`,
        },
        { category: 'subprocess-timeout', kind: 'timeout' },
        { category: 'command-unavailable', kind: 'missing' },
        {
            category: null,
            operation: 'head-object',
            stderr: `An error occurred (AccessDenied) when calling the GetObject operation: ${secret}`,
        },
        { category: null, kind: 'success' },
    ];
    for (const awsCase of cases) {
        const prelude = `
import json,runpy,subprocess,sys
fixture=json.loads(${JSON.stringify(JSON.stringify(awsCase))})
command=["aws","s3api",fixture.get("operation","get-object"),"--key",${JSON.stringify(secret)}]
raw=fixture.get("stderr",${JSON.stringify(secret)})
if fixture.get("bytes"): raw=raw.encode()
kind=fixture.get("kind")
if kind=="timeout": expected_error=subprocess.TimeoutExpired(command,30,stderr=raw)
elif kind=="missing": expected_error=FileNotFoundError(${JSON.stringify(secret)})
else: expected_error=subprocess.CalledProcessError(254,command,stderr=raw)
def fake_run(actual,*args,**kwargs):
    assert actual==command and args==()
    assert kwargs=={"check":True,"capture_output":True,"timeout":30}
    if kind=="success": return subprocess.CompletedProcess(command,0)
    raise expected_error
def fake_script(location,run_name):
    assert location=="/usr/local/sbin/vendure-file-backup-retention.py"
    assert sys.argv==[location,"--dry-run"] and run_name=="__main__"
    try:
        subprocess.run(command,check=True,capture_output=True,timeout=30)
    except (subprocess.CalledProcessError,subprocess.TimeoutExpired,OSError) as error:
        assert error is expected_error
        print(json.dumps({"status":"blocked","reason":"offsite-checksum-read-failed","protected":["one","two","three"]}))
        raise SystemExit(1)
    print(json.dumps({"status":"ok","protected":["one","two","three"]}))
subprocess.run=fake_run
runpy.run_path=fake_script
`;
        const result = spawnSync('python3', ['-c', prelude + observerArgs[1], ...observerArgs.slice(2)], {
            encoding: 'utf8',
            timeout: 10000,
        });
        assert.equal(result.status, awsCase.kind === 'success' ? 0 : 1, awsCase.category ?? awsCase.kind);
        assert.equal(result.stderr.includes(secret), false);
        assert.equal(JSON.parse(result.stdout).status, awsCase.kind === 'success' ? 'ok' : 'blocked');
        const report = operations.inspectFileBackupRetention({
            exists: () => true,
            run: (_binary, args) => (args.length === 2 ? runtime : result),
        });
        assert.equal(report.exitCode, result.status);
        assert.equal(report.keptCount, 3);
        assert.deepEqual(report.awsGetObjectFailureCounts, awsCase.category ? { [awsCase.category]: 1 } : {});
        assert.equal(JSON.stringify(report).includes(secret), false);
        if (awsCase.kind !== 'success') assert.deepEqual(report.reasons, ['offsite-checksum-read-failed']);
    }
});

void test('AWS diagnostic marker never forwards unapproved keys and survives malformed gate JSON', () => {
    for (const stdout of ['not-json', '{"status":"blocked","reason":"offsite-checksum-read-failed"}']) {
        const report = operations.inspectFileBackupRetention({
            exists: () => true,
            run: (_binary, args) =>
                args.length === 2
                    ? { status: 0, stdout: '{"version":"3.12.3","rmtreeDirFd":true}' }
                    : {
                          status: 1,
                          stdout,
                          stderr:
                              'private-raw-stderr\nVENDURE_RETENTION_AWS_DIAGNOSTIC=' +
                              '{"AccessDenied":1,"private-key":4,"NoSuchKey":"private-value","NoSuchVersion":-1}\n',
                      },
        });
        assert.deepEqual(report.awsGetObjectFailureCounts, { AccessDenied: 1 });
        assert.equal(JSON.stringify(report).includes('private-'), false);
    }
});

void test('mailbox inspection pins the live revision and never forwards secrets or raw child errors', () => {
    const runtimeSha = 'b'.repeat(40);
    const request = operations.validateRequest({
        OPS_OPERATION: 'inspect-icloud-relay',
        OPS_SOURCE_SHA: sourceSha,
        OPS_EXPECTED_RUNTIME_SHA: runtimeSha,
    });
    assert.throws(
        () =>
            operations.validateRequest({
                OPS_OPERATION: 'inspect-icloud-relay',
                OPS_SOURCE_SHA: sourceSha,
            }),
        /exact expected runtime SHA/u,
    );
    assert.throws(
        () =>
            operations.validateRequest({
                OPS_OPERATION: 'inspect-icloud-relay',
                OPS_SOURCE_SHA: sourceSha,
                OPS_EXPECTED_RUNTIME_SHA: runtimeSha,
                OPS_EXPECTED_PLAN_SHA256: 'c'.repeat(64),
            }),
        /does not accept a write approval/u,
    );
    const secret = 'private-fixture-value-never-forward';
    const receipt = {
        diagnostic: 'icloud-relay',
        category: 'PARTIAL_FAILURE',
        login: {
            operation: 'login',
            status: 200,
            contentType: 'json',
            category: 'OK',
            count: null,
            errorCount: 0,
            code: null,
            path: null,
            password: secret,
        },
        channelCount: 1,
        channelsTruncated: false,
        token: secret,
        channels: [
            {
                channelIndex: 1,
                isDefaultChannel: true,
                probes: [
                    {
                        operation: 'primary_full',
                        status: 200,
                        contentType: 'json',
                        category: 'GRAPHQL_ERROR',
                        count: null,
                        errorCount: 2,
                        code: 'INTERNAL_SERVER_ERROR',
                        path: ['icloudPrimaryAccounts', 0, 'remainingDays'],
                        message: secret,
                        data: [{ email: secret, masterQueryCode: secret }],
                    },
                ],
            },
        ],
    };
    let calls = 0;
    const dependencies = {
        inspect: () => ({ markerSha: runtimeSha }),
        checkAncestry: (before, after) => assert.deepEqual([before, after], [runtimeSha, sourceSha]),
        spawn: (command, args, options) => {
            calls++;
            assert.equal(command, '/usr/bin/node');
            assert.equal(args.length, 3);
            assert.equal(args[0], '--env-file=/var/www/kaiyuangouwu/packages/dev-server/.env');
            assert.equal(path.basename(args[1]), 'icloud-relay-diagnostic.mjs');
            assert.equal(args[2], '--health-only');
            assert.equal(options.timeout, 70000);
            assert.equal(options.maxBuffer, 16384);
            assert.deepEqual(options.stdio, ['ignore', 'pipe', 'pipe']);
            return { status: 1, stdout: JSON.stringify(receipt), stderr: secret };
        },
    };
    const result = operations.inspectIcloudRelay(request, dependencies);
    assert.equal(result.category, 'PARTIAL_FAILURE');
    assert.equal(result.runtimeSha, runtimeSha);
    assert.equal(result.channels[0].probes[0].code, 'INTERNAL_SERVER_ERROR');
    assert.deepEqual(result.channels[0].probes[0].path, ['icloudPrimaryAccounts', 0, 'remainingDays']);
    assert.ok(!JSON.stringify(result).includes(secret));
    assert.throws(
        () =>
            operations.inspectIcloudRelay(request, {
                ...dependencies,
                inspect: () => ({ markerSha: sourceSha }),
            }),
        /Production runtime SHA changed/u,
    );
    assert.equal(calls, 1);
    const healthy = {
        ...receipt,
        category: 'OK',
        channels: [
            {
                channelIndex: 1,
                isDefaultChannel: true,
                probes: ['primary_minimal', 'alias_minimal', 'primary_full', 'alias_full'].map(operation => ({
                    operation,
                    status: 200,
                    contentType: 'json',
                    category: 'OK',
                    count: 0,
                    errorCount: 0,
                    code: null,
                    path: null,
                })),
            },
        ],
    };
    assert.equal(
        operations.inspectIcloudRelay(request, {
            ...dependencies,
            spawn: () => ({ status: 0, stdout: JSON.stringify(healthy) }),
        }).category,
        'OK',
    );
    for (const patch of [{ status: 500 }, { contentType: 'html' }, { errorCount: 1 }]) {
        assert.throws(
            () =>
                operations.inspectIcloudRelay(request, {
                    ...dependencies,
                    spawn: () => ({
                        status: 0,
                        stdout: JSON.stringify({
                            ...healthy,
                            login: { ...healthy.login, ...patch },
                        }),
                    }),
                }),
            /Mailbox diagnostic receipt was invalid/u,
        );
    }
    for (const child of [
        { status: null, error: new Error(secret), stdout: secret, stderr: secret },
        { status: 1, stdout: secret, stderr: secret },
        { status: 0, stdout: JSON.stringify({ ...receipt, category: secret }), stderr: secret },
        { status: 0, stdout: JSON.stringify({ ...receipt, category: 'OK' }), stderr: secret },
        { status: 0, stdout: ' '.repeat(13000), stderr: secret },
    ]) {
        assert.throws(
            () =>
                operations.inspectIcloudRelay(request, {
                    ...dependencies,
                    spawn: () => child,
                }),
            error => !error.message.includes(secret),
        );
    }
    const workflow = readFileSync(
        path.join(repositoryRoot, '.github/workflows/production_operations.yml'),
        'utf8',
    );
    assert.match(workflow, /- inspect-icloud-relay/u);
    assert.match(
        workflow,
        /if operation_name == 'inspect-icloud-relay':\n\s+lines.extend\(\[\n\s+transport\('deploy\/icloud-relay-diagnostic.mjs'/u,
    );
    assert.match(workflow, /"\$OPS_OPERATION" == "inspect-icloud-relay"[\s\S]*git merge-base --is-ancestor/u);
});

void test('image readiness rejects failed antivirus and missing sockets before a release', () => {
    const calls = [];
    const healthy = { status: 'ok', output: 'LoadState=loaded\nActiveState=active\nSubState=running' };
    const inspect = (antivirus = healthy, socketExists = () => true) =>
        operations.inspectImageServices((command, args) => {
            calls.push([command, args]);
            return args[1] === 'vendure-clamd.service' ? antivirus : healthy;
        }, socketExists);
    assert.equal(inspect().ready, true);
    assert.equal(inspect({ status: 'unavailable' }).ready, false);
    assert.equal(
        inspect({
            status: 'ok',
            output: 'LoadState=loaded\nActiveState=failed\nSubState=failed\nResult=start-limit-hit',
        }).ready,
        false,
    );
    assert.equal(
        inspect({ status: 'ok', output: 'LoadState=loaded\nActiveState=activating\nSubState=start' }).ready,
        false,
    );
    for (const missing of ['/run/clamav/clamd.ctl', '/run/vendure-image-worker/processor.sock']) {
        assert.equal(inspect(healthy, socket => socket !== missing).ready, false);
    }
    for (const [command, args] of calls) {
        assert.equal(command, 'systemctl');
        assert.equal(args[0], 'show');
        assert.ok(['vendure-clamd.service', 'vendure-image-worker.service'].includes(args[1]));
        assert.doesNotMatch(args[2], /Environment|ExecStart|Journal/u);
    }
});

void test('release preflight reads independent frontend revisions and detects missing bootstrap pointers', t => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'vendure-frontend-revisions-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const runtime = path.join(root, 'runtime');
    const plan = { markerSha: sourceSha, currentRuntime: runtime };
    assert.equal(
        operations.frontendRevisionEvidence(plan, root),
        'PRODUCTION_FRONTEND_REVISIONS storefront=unknown next-admin=unknown\n',
    );
    for (const component of ['storefront', 'next-admin']) {
        const dist = path.join(runtime, 'packages', component, 'dist');
        mkdirSync(dist, { recursive: true });
        symlinkSync(dist, path.join(root, `kaiyuangouwu-${component}-current`));
    }
    assert.equal(
        operations.frontendRevisionEvidence(plan, root),
        `PRODUCTION_FRONTEND_REVISIONS storefront=${sourceSha} next-admin=${sourceSha}\n`,
    );
    const frontendSha = 'b'.repeat(40);
    writeFileSync(
        path.join(runtime, 'packages/next-admin/dist/frontend-release.json'),
        JSON.stringify({ sourceSha: frontendSha }),
    );
    assert.equal(
        operations.frontendRevisionEvidence(plan, root),
        `PRODUCTION_FRONTEND_REVISIONS storefront=${sourceSha} next-admin=${frontendSha}\n`,
    );
    const source = readFileSync(path.join(repositoryRoot, 'deploy/production-operations.cjs'), 'utf8');
    const preflight = source.slice(
        source.indexOf("if (request.operation === 'preflight-release')"),
        source.indexOf("if (request.operation === 'inspect-storefront-config')"),
    );
    assert.match(preflight, /process\.stdout\.write\(frontendRevisionEvidence\(plan\)\)/u);
});

void test('release workflow ships the fixed live preflight inputs and migration registry', () => {
    const workflow = readFileSync(
        path.join(repositoryRoot, '.github/workflows/production_operations.yml'),
        'utf8',
    );
    assert.match(workflow, /workflow_call:/u);
    assert.match(workflow, /preflight-release/u);
    assert.match(workflow, /plan-offsite-file-backup-config/u);
    assert.match(workflow, /apply-offsite-file-backup-config-reviewed/u);
    assert.match(workflow, /OPS_EXPECTED_CHANNEL_CODES/u);
    assert.match(workflow, /deploy\/usdt-migration-guard\.cjs/u);
    assert.match(workflow, /packages\/dev-server\/migrations\/index\.ts/u);
    assert.match(workflow, /ref: \$\{\{ inputs\.source_sha \|\| github\.sha \}\}/u);
    assert.match(workflow, /lzma\.compress\(contents, format=lzma\.FORMAT_XZ, preset=6\)/u);
    assert.match(workflow, /Path\(path\)\.read_bytes\(\)\.decode\('utf-8'\)/u);
    assert.match(workflow, /\| base64 -d \| python3 -c/u);
    assert.match(workflow, /len\(payload\.encode\('utf-8'\)\) <= 80_000/u);
    assert.match(
        workflow,
        new RegExp(
            String.raw`if operation_name == 'diagnose':\n[^\n]+usdt-migration-guard[^\n]+\n` +
                String.raw`[^\n]+transport\('deploy\/production-order-error-summary\.cjs', ` +
                String.raw`'production-order-error-summary\.cjs'\)`,
            'u',
        ),
    );
    assert.match(workflow, /git merge-base --is-ancestor "\$OPS_EXPECTED_RUNTIME_SHA" "\$OPS_SOURCE_SHA"/u);
    assert.match(workflow, /audit-administrator-product-readiness/u);
    assert.match(workflow, /plan-asset-webp-migration/u);
    assert.match(workflow, /apply-asset-webp-migration-reviewed/u);
    assert.match(workflow, /transport\('packages\/dev-server\/scripts\/asset-webp-migration\.mjs'/u);
    assert.match(workflow, /\[\[ "\$OPS_PRODUCT_ID" =~ \^\[1-9\]\[0-9\]\*\$ \]\]/u);
    assert.match(workflow, /OPS_PRODUCT_ID=\{product_id\}/u);
    assert.match(
        workflow,
        /'backup-database',[\s\S]*'apply-order-sales-ownership-backfill-reviewed',[\s\S]*'apply-moyao-default-store-migration-reviewed'/u,
    );
    const backupFiles = [
        'vendure-mysql-backup',
        'vendure-mysql-backup-manifest.py',
        'vendure-backup-s3-guard.py',
    ];
    for (const backupTool of backupFiles) {
        assert.ok(workflow.includes(`'${backupTool}'`));
        assert.ok(readFileSync(path.join(repositoryRoot, 'deploy/systemd', backupTool)).length > 0);
    }
    assert.match(workflow, /transport\(f'deploy\/systemd\/\{tool\}', f'systemd\/\{tool\}'\)/u);
    assert.match(workflow, /sudo -n install -o root -g root -m 0755[^\n]+\/usr\/local\/sbin\/\{tool\}/u);
    assert.doesNotMatch(workflow, /git diff --name-only "\$OPS_EXPECTED_RUNTIME_SHA"/u);

    const commonFiles = [
        'deploy/production-operations.cjs',
        'deploy/systemd/vendure-production-release-retention.cjs',
    ];
    const bundles = [
        [...commonFiles, 'deploy/usdt-migration-guard.cjs', 'deploy/production-order-error-summary.cjs'],
        [...commonFiles, 'deploy/icloud-relay-diagnostic.mjs', 'deploy/icloud-relay-receipt.cjs'],
        [...commonFiles, ...backupFiles.map(file => `deploy/systemd/${file}`)],
        [
            ...commonFiles,
            ...backupFiles.map(file => `deploy/systemd/${file}`),
            'packages/dev-server/scripts/order-sales-ownership-backfill.mjs',
        ],
        [
            ...commonFiles,
            ...backupFiles.map(file => `deploy/systemd/${file}`),
            'packages/dev-server/scripts/moyao-default-store-migration.mjs',
        ],
        [...commonFiles, 'deploy/two-factor-key-backup.py'],
        [...commonFiles, 'deploy/verify-runtime-security-dependencies.cjs'],
        [
            ...commonFiles,
            'deploy/storefront-configuration-guard.mjs',
            'deploy/storefront-saved-configuration.mjs',
            'deploy/usdt-migration-guard.cjs',
            'packages/dev-server/migrations/index.ts',
        ],
        [
            ...commonFiles,
            'deploy/usdt-migration-guard.cjs',
            'packages/dev-server/migrations/index.ts',
            'packages/dev-server/scripts/store-autonomy-data-audit.mjs',
            'packages/dev-server/scripts/store-isolation-data-preflight.mjs',
            'packages/dev-server/scripts/store-isolation-ownership-evidence.mjs',
            'packages/dev-server/scripts/store-isolation-customer-dependencies.mjs',
        ],
        [
            ...commonFiles,
            'deploy/product-stock-ownership-receipt.cjs',
            'packages/dev-server/scripts/store-isolation-data-preflight.mjs',
            'packages/dev-server/scripts/store-isolation-ownership-evidence.mjs',
            'packages/dev-server/scripts/store-isolation-customer-dependencies.mjs',
            'packages/dev-server/scripts/administrator-access-preflight.mjs',
            'packages/dev-server/scripts/product-ownership-preflight.mjs',
        ],
        [...commonFiles, 'packages/dev-server/scripts/order-sales-ownership-backfill.mjs'],
        [...commonFiles, 'packages/dev-server/scripts/moyao-default-store-migration.mjs'],
        [
            ...commonFiles,
            ...backupFiles.map(file => `deploy/systemd/${file}`),
            'packages/dev-server/scripts/asset-webp-migration.mjs',
        ],
        [...commonFiles, 'deploy/systemd/vendure-backup-s3-guard.py'],
        [
            ...commonFiles,
            'deploy/historical-asset-cleanup.cjs',
            'deploy/historical-asset-cleanup-operations.cjs',
            'deploy/governance-preflight-transport.cjs',
        ],
    ];
    const compression = spawnSync(
        'python3',
        [
            '-c',
            `import base64, json, lzma, sys
print(json.dumps([len(base64.b64encode(lzma.compress(
    json.dumps(files, ensure_ascii=False, separators=(',', ':')).encode('utf-8'),
    format=lzma.FORMAT_XZ, preset=6))) for files in json.load(sys.stdin)]))`,
        ],
        {
            input: JSON.stringify(
                bundles.map(files =>
                    files.map(file => ({
                        path: file.startsWith('deploy/')
                            ? file.slice('deploy/'.length)
                            : `repository/${file}`,
                        content: readFileSync(path.join(repositoryRoot, file), 'utf8'),
                    })),
                ),
            ),
            encoding: 'utf8',
        },
    );
    assert.equal(compression.status, 0, compression.stderr);
    const encodedBytes = JSON.parse(compression.stdout);
    assert.ok(
        Math.max(...encodedBytes) < 78_000,
        `Largest compressed production operation bundle uses ${Math.max(...encodedBytes)} bytes`,
    );
});

void test('every existing production operation fits both unchanged transport budgets', t => {
    const workflow = readFileSync(
        path.join(repositoryRoot, '.github/workflows/production_operations.yml'),
        'utf8',
    );
    const generator = workflow.match(/python3 - <<'PY'\n([\s\S]*?)\n\s+PY/u)?.[1];
    assert.ok(generator?.includes('def encode_files(files):'));
    const source = readFileSync(path.join(repositoryRoot, 'deploy/production-operations.cjs'), 'utf8');
    const allowed = source.match(
        /function validateRequest\(environment\)[\s\S]*?\[([\s\S]*?)\]\.includes\(operation\)/u,
    )?.[1];
    assert.ok(allowed);
    const operationNames = [...allowed.matchAll(/'([^']+)'/gu)].map(match => match[1]);
    const temporary = controlledDiagnosticFixture('transport-');
    t.after(() => rmSync(temporary, { recursive: true, force: true }));
    const result = spawnSync(
        'python3',
        [
            '-c',
            `import base64, json, lzma, os, re, shlex, subprocess, sys, tempfile, textwrap
from pathlib import Path
request = json.load(sys.stdin)
generator = compile(textwrap.dedent(request['generator']), '<existing-transport>', 'exec')
os.environ.update(request['environment'])
budgets = []
for operation in request['operations']:
    os.environ['OPS_OPERATION'] = operation
    os.environ['OPS_NOTIFICATION_PUBLIC_KEY'] = 'A' * 1000 if operation == 'prepare-notification-secret-transfer' else ''
    scope = {}
    exec(generator, scope)
    payload = Path(os.environ['RUNNER_TEMP'], 'operations-ssm-parameters.json').read_bytes()
    command = json.loads(payload)['commands'][0]
    encoded = re.findall(r"printf '%s' '([A-Za-z0-9+/=]+)'", command)
    assert len(encoded) == 1, 'Production controls must share one compressed package'
    entries = json.loads(lzma.decompress(base64.b64decode(encoded[0]), format=lzma.FORMAT_XZ))
    assert entries == scope['selected_files'], 'Compressed controls differ from selected dependencies'
    with tempfile.TemporaryDirectory(prefix='unpack-', dir=os.environ['RUNNER_TEMP']) as directory:
        root = Path(directory)
        for name in ['systemd', 'repository/packages/dev-server/migrations', 'repository/packages/dev-server/scripts']:
            (root / name).mkdir(parents=True, exist_ok=True)
        wire_lines = scope['lines'][:scope['bundle_index'] + 1]
        wire_lines = ['operations_dir=' + shlex.quote(str(root)) if line.startswith('operations_dir=')
                      else ':' if line.startswith("trap '") else line for line in wire_lines]
        unpacked = subprocess.run(['bash', '-c', '\\n'.join(wire_lines)], text=True, capture_output=True)
        assert unpacked.returncode == 0, unpacked.stderr
        for entry in entries:
            source = entry['path'].removeprefix('repository/') if entry['path'].startswith('repository/') else 'deploy/' + entry['path']
            assert (root / entry['path']).read_bytes() == Path(source).read_bytes(), 'Unpacked control bytes differ'
        repeated = subprocess.run([sys.executable, '-c', scope['unpack'], str(root), json.dumps(scope['expected_paths'])],
                                  input=lzma.compress(json.dumps(entries).encode('utf-8'), format=lzma.FORMAT_XZ, preset=6), capture_output=True)
        assert repeated.returncode != 0, 'Decoder must not overwrite an existing control'
    if not budgets:
        bad_cases = [
            ([{'path': '/outside.cjs', 'content': 'fixture'}], ['/outside.cjs']),
            ([{'path': '../outside.cjs', 'content': 'fixture'}], ['../outside.cjs']),
            ([{'path': 'unknown.cjs', 'content': 'fixture'}], ['production-operations.cjs']),
            ([entries[0], entries[0]], [entries[0]['path'], 'systemd/fixture.cjs']),
        ]
        for bad_entries, expected in bad_cases:
            with tempfile.TemporaryDirectory(prefix='refuse-', dir=os.environ['RUNNER_TEMP']) as directory:
                rejected = subprocess.run([sys.executable, '-c', scope['unpack'], directory, json.dumps(expected)],
                                          input=lzma.compress(json.dumps(bad_entries).encode('utf-8'), format=lzma.FORMAT_XZ, preset=6), capture_output=True)
                assert rejected.returncode != 0, 'Unsafe, unknown or repeated destination must be rejected'
                assert not list(Path(directory).iterdir()), 'Decoder wrote before validating all paths'
        malformed = [b'not-an-xz-stream', base64.b64decode(encoded[0])[:-1]]
        for bad_payload in malformed:
            with tempfile.TemporaryDirectory(prefix='malformed-', dir=os.environ['RUNNER_TEMP']) as directory:
                rejected = subprocess.run([sys.executable, '-c', scope['unpack'], directory, json.dumps(scope['expected_paths'])],
                                          input=bad_payload, capture_output=True)
                assert rejected.returncode != 0, 'Malformed or truncated compressed content must be rejected'
                assert not list(Path(directory).iterdir()), 'Decoder wrote before validating compressed content'
    budgets.append({
        'operation': operation, 'payloadBytes': len(payload),
        'encodedSourceBytes': sum(map(len, encoded)),
        'hasErrorSummary': 'production-order-error-summary.cjs' in command,
    })
print(json.dumps(budgets))`,
        ],
        {
            cwd: repositoryRoot,
            input: JSON.stringify({
                generator,
                operations: operationNames,
                environment: {
                    RUNNER_TEMP: temporary,
                    OPS_SOURCE_SHA: sourceSha,
                    OPS_EXPECTED_RUNTIME_SHA: 'b'.repeat(40),
                    OPS_EXPECTED_PLAN_SHA256: 'c'.repeat(64),
                    OPS_EXPECTED_CHANNEL_CODES: 'fixture-channel',
                    OPS_PRODUCT_ID: '1',
                    OPS_NOTIFICATION_PUBLIC_KEY: 'A'.repeat(1000),
                },
            }),
            encoding: 'utf8',
        },
    );
    assert.equal(result.status, 0, result.stderr);
    const budgets = JSON.parse(result.stdout);
    assert.equal(budgets.length, operationNames.length);
    for (const budget of budgets) {
        assert.ok(budget.payloadBytes <= 80_000, `${budget.operation} SSM request exceeds 80000 bytes`);
        assert.ok(
            budget.encodedSourceBytes < 78_000,
            `${budget.operation} source bundle reaches 78000 bytes`,
        );
        assert.equal(budget.hasErrorSummary, budget.operation === 'diagnose');
    }
});

void test('asset WebP migration requires a pinned runtime, reviewed plan and verified backup', () => {
    const digest = 'b'.repeat(64);
    const plan = {
        schema: 'vendure-asset-webp-migration-v1',
        remaining: 2,
        metadataRemaining: 2,
        selected: 2,
        operationDigest: digest,
    };
    const calls = [];
    const runtime = { markerSha: sourceSha, currentRuntime: '/var/www/runtime' };
    const result = operations.runAssetWebpMigration(
        {
            operation: 'apply-asset-webp-migration-reviewed',
            sourceSha,
            expectedRuntimeSha: sourceSha,
            expectedPlanSha256: digest,
        },
        {
            inspect: () => runtime,
            health: () => ({
                status: 'ok',
                output: 'Result=success\nExecMainStatus=0\nActiveState=inactive',
            }),
            backup: () => {
                calls.push('backup');
                return { offsite: true };
            },
            spawn: (_binary, args) => {
                calls.push(args.at(-2) === 'apply' ? 'apply' : args.at(-1));
                return {
                    status: 0,
                    stdout: JSON.stringify(
                        args.includes('verify')
                            ? { remaining: 0, databaseRemaining: 0, metadataRemaining: 0 }
                            : plan,
                    ),
                };
            },
        },
    );
    assert.deepEqual(calls, ['plan', 'backup', 'apply', 'verify']);
    assert.equal(result.verification.remaining, 0);
    assert.equal(result.applied, true);
    assert.throws(() =>
        operations.runAssetWebpMigration(
            {
                operation: 'apply-asset-webp-migration-reviewed',
                sourceSha,
                expectedRuntimeSha: sourceSha,
                expectedPlanSha256: 'c'.repeat(64),
            },
            {
                inspect: () => runtime,
                health: () => ({
                    status: 'ok',
                    output: 'Result=success\nExecMainStatus=0\nActiveState=inactive',
                }),
                backup: () => assert.fail('An altered plan must not create a backup or write'),
                spawn: () => ({ status: 0, stdout: JSON.stringify(plan) }),
            },
        ),
    );
});

void test('read-only storefront inspection accepts an older running ancestor but rejects unrelated revisions', () => {
    const deployedSha = 'b'.repeat(40);
    const calls = [];
    operations.assertStorefrontInspectionRevision(deployedSha, sourceSha, (...args) => calls.push(args));
    assert.deepEqual(calls, [[deployedSha, sourceSha]]);
    assert.throws(
        () =>
            operations.assertStorefrontInspectionRevision(deployedSha, sourceSha, () => {
                throw new Error('PRIVATE_GIT_ERROR');
            }),
        /not an ancestor/u,
    );
    assert.throws(() =>
        operations.assertStorefrontInspectionRevision('invalid', sourceSha, () =>
            assert.fail('must not run'),
        ),
    );
});

void test('inspection fetches Git objects from the production origin before verifying ancestry', () => {
    const calls = [];
    operations.refreshInspectionHistory('b'.repeat(40), sourceSha, (command, args, options) => {
        calls.push({ command, args, options });
    });
    assert.deepEqual(
        calls.map(call => call.args.slice(7)),
        [
            [
                '-c',
                'credential.helper=',
                '-c',
                'core.askPass=/usr/bin/false',
                'fetch',
                '--no-tags',
                '--no-write-fetch-head',
                '--refmap=',
                'origin',
                'refs/heads/main',
            ],
            ['merge-base', '--is-ancestor', 'b'.repeat(40), sourceSha],
        ],
    );
    assert.ok(calls.every(call => call.command === 'sudo' && call.options.timeout === 30000));
    assert.ok(
        calls.every(
            call => call.args.slice(0, 7).join(' ') === '-n -H -u ubuntu git -C /var/www/kaiyuangouwu',
        ),
    );
});

for (const [code, stderr, expected] of [
    ['ETIMEDOUT', 'PRIVATE_GIT_ERROR', 'ETIMEDOUT'],
    ['', 'Connection reset by peer PRIVATE_GIT_ERROR', 'ECONNRESET'],
    ['', 'Could not resolve hostname github.com PRIVATE_GIT_ERROR', 'EAI_AGAIN'],
    ['', 'The requested URL returned error: 503 PRIVATE_GIT_ERROR', 'HTTP 503'],
    ['', 'Permission denied (publickey) PRIVATE_GIT_ERROR', 'Permission denied'],
    ['', 'PRIVATE_GIT_ERROR', 'FETCH_FAILED'],
]) {
    void test(`inspection reports only the safe Git refresh category: ${expected}`, () => {
        assert.throws(
            () =>
                operations.assertStorefrontInspectionRevision('b'.repeat(40), sourceSha, (before, after) =>
                    operations.refreshInspectionHistory(before, after, () => {
                        throw Object.assign(new Error('PRIVATE_GIT_ERROR'), {
                            code,
                            stderr: Buffer.from(stderr),
                        });
                    }),
                ),
            error => {
                assert.equal(error.message, `Production inspection Git history refresh failed: ${expected}`);
                assert.ok(!error.message.includes('PRIVATE_GIT_ERROR'));
                return true;
            },
        );
    });
}

for (const status of [1, 128]) {
    void test(`inspection distinguishes ancestry mismatch from missing Git history: ${status}`, () => {
        assert.throws(
            () =>
                operations.assertStorefrontInspectionRevision('b'.repeat(40), sourceSha, (before, after) =>
                    operations.refreshInspectionHistory(before, after, (_command, args) => {
                        if (args[7] === 'merge-base')
                            throw Object.assign(new Error('PRIVATE_GIT_ERROR'), { status });
                    }),
                ),
            status === 1 ? /not an ancestor/u : /history is unavailable/u,
        );
    });
}

void test('inspection forwards only fixed query failure codes and never raw stderr', () => {
    const failure =
        'STOREFRONT_CONFIGURATION_QUERY_FAILED operation=ConfigurationGuardContent reason=TIMEOUT';
    assert.equal(operations.storefrontInspectionFailure({ stderr: `PRIVATE_ERROR\n${failure}\n` }), failure);
    const loginFailure =
        'STOREFRONT_CONFIGURATION_QUERY_FAILED operation=ConfigurationGuardLogin reason=API_ERROR code=INTERNAL_SERVER_ERROR path=login.channels.0.code';
    assert.equal(
        operations.storefrontInspectionFailure({ stderr: `PRIVATE_ERROR\n${loginFailure}\n` }),
        loginFailure,
    );
    const publishedFailure = [
        'STOREFRONT_CONFIGURATION_QUERY_FAILED operation=ConfigurationGuardPublished reason=API_ERROR',
        'host=moyaoai.com locale=zh_Hans code=INTERNAL_SERVER_ERROR path=storefrontContent.0.imageUrl',
    ].join(' ');
    assert.equal(
        operations.storefrontInspectionFailure({ stderr: `PRIVATE_ERROR\n${publishedFailure}\n` }),
        publishedFailure,
    );
    assert.equal(
        operations.storefrontInspectionFailure({
            stderr: 'Shop API Channel mismatch\n\nprivate channel IDs',
        }),
        'STOREFRONT_CONFIGURATION_CHECK_FAILED reason=SHOP_CHANNEL_MISMATCH',
    );
    assert.equal(
        operations.storefrontInspectionFailure({ stderr: 'Storefront operational state is missing\n' }),
        'STOREFRONT_CONFIGURATION_CHECK_FAILED reason=OPERATIONAL_STATE_MISSING',
    );
    assert.equal(
        operations.storefrontInspectionFailure({
            stderr: 'Production preflight cannot access required Channel my-malaysia\nPRIVATE_DETAIL',
        }),
        'STOREFRONT_CONFIGURATION_CHECK_FAILED reason=REQUIRED_CHANNEL_MISSING',
    );
    for (const stderr of [
        'PRIVATE_ERROR',
        `${failure} PRIVATE_SECRET`,
        'Production preflight cannot access required Channel value with PRIVATE_SECRET',
        'STOREFRONT_CONFIGURATION_QUERY_FAILED operation=PRIVATE_SECRET reason=TIMEOUT',
    ]) {
        assert.equal(
            operations.storefrontInspectionFailure({ stderr }),
            'Read-only storefront configuration inspection failed',
        );
    }
});

void test('repository diagnostics distinguish tracked changes, renamed paths and untracked private files', t => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'vendure-git-diagnosis-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const git = args =>
        execFileSync('git', ['--no-optional-locks', '-C', root, ...args], {
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'pipe'],
        });
    git(['init', '-b', 'main']);
    git(['config', 'user.name', 'Diagnostic fixture']);
    git(['config', 'user.email', 'fixture@example.test']);
    writeFileSync(path.join(root, 'source.txt'), 'original\n');
    writeFileSync(path.join(root, 'rename source.txt'), 'unchanged\n');
    git(['add', '.']);
    git(['commit', '-m', 'fixture']);
    const head = git(['rev-parse', 'HEAD']).trim();
    git(['update-ref', 'refs/remotes/origin/main', head]);
    const clean = operations.inspectRepositoryState(head, git);
    assert.equal(clean.clean, true);
    assert.equal(clean.branch, 'main');
    assert.equal(clean.headMatchesOperationsSource, true);
    assert.equal(clean.originMainMatchesOperationsSource, true);
    const sentinel = 'PRIVATE_PATH_MUST_NOT_APPEAR';
    mkdirSync(path.join(root, sentinel));
    writeFileSync(path.join(root, sentinel, '.env'), 'FAKE_CREDENTIAL');
    writeFileSync(path.join(root, sentinel, 'line\nbreak.txt'), 'fixture');
    const untracked = operations.inspectRepositoryState(head, git);
    assert.equal(untracked.clean, false);
    assert.equal(untracked.trackedClean, true);
    assert.equal(untracked.untrackedFiles, 2);
    git(['mv', 'rename source.txt', 'renamed\nfile.txt']);
    writeFileSync(path.join(root, 'source.txt'), 'modified\n');
    const dirty = operations.inspectRepositoryState(sourceSha, git);
    assert.equal(dirty.trackedChanges, 2);
    assert.equal(dirty.stagedChanges, 1);
    assert.equal(dirty.unstagedChanges, 1);
    assert.equal(dirty.untrackedFiles, 2);
    assert.equal(dirty.conflicts, 0);
    assert.equal(dirty.clean, false);
    assert.equal(dirty.trackedClean, false);
    assert.equal(dirty.headMatchesOperationsSource, false);
    assert.equal(JSON.stringify(dirty).includes(sentinel), false);
    assert.equal(JSON.stringify(dirty).includes('FAKE_CREDENTIAL'), false);
    assert.equal(JSON.stringify(dirty).includes('source.txt'), false);
});

void test('failed and truncated Git results stay unavailable, never clean or exposing command errors', () => {
    assert.deepEqual(
        operations.inspectRepositoryState(sourceSha, () => {
            throw new Error('FAKE_SECRET_IN_GIT_STDERR');
        }),
        { status: 'unavailable' },
    );
    const readGit = args => {
        if (args[0] === 'status') return ' M incomplete-path';
        if (args.includes('--abbrev-ref')) return 'main\n';
        return `${sourceSha}\n`;
    };
    assert.deepEqual(operations.inspectRepositoryState(sourceSha, readGit), { status: 'unavailable' });
});

void test(
    'Linux root retains the existing foreign-owned lock without changing ownership',
    {
        skip: process.platform !== 'linux' || process.getuid?.() !== 0,
    },
    t => {
        const root = mkdtempSync(path.join(os.tmpdir(), 'vendure-operations-lock-'));
        t.after(() => rmSync(root, { recursive: true, force: true }));
        chmodSync(root, 0o1777);
        const lock = path.join(root, 'deploy.lock');
        writeFileSync(lock, '');
        chownSync(lock, 1000, 1000);
        chmodSync(lock, 0o644);
        const contender = `const {openSync}=require('node:fs'); const {spawnSync}=require('node:child_process');
        const fd=openSync(${JSON.stringify(lock)},'r');
        process.exit(spawnSync('flock',['--exclusive','--nonblock','3'],{stdio:['ignore','ignore','ignore',fd]}).status);`;
        const contend = () => spawnSync(process.execPath, ['-e', contender]).status;
        operations.withProductionLock(() => assert.equal(contend(), 1), lock);
        assert.equal(contend(), 0);
        assert.equal(statSync(lock).uid, 1000);
        assert.equal(statSync(lock).mode % 0o1000, 0o644);
        assert.throws(
            () =>
                operations.withProductionLock(() => {
                    throw new Error('fixture failure');
                }, lock),
            /fixture failure/u,
        );
        assert.equal(contend(), 0);
        assert.throws(() =>
            operations.withProductionLock(() => assert.fail('must not run'), path.join(root, 'missing')),
        );
        assert.equal(existsSync(path.join(root, 'missing')), false);
    },
);

void test(
    'Linux root restores a reboot-cleared lock as the deployment account without replacing it',
    {
        skip: process.platform !== 'linux' || process.getuid?.() !== 0,
    },
    t => {
        const root = mkdtempSync(path.join(os.tmpdir(), 'vendure-operations-lock-'));
        t.after(() => rmSync(root, { recursive: true, force: true }));
        chmodSync(root, 0o1777);
        const lock = path.join(root, 'deploy.lock');
        const owner = 'nobody';
        const ownerId = Number(execFileSync('id', ['-u', owner], { encoding: 'utf8' }).trim());
        operations.restoreMissingProductionLock(lock, owner);
        const first = statSync(lock);
        assert.equal(first.uid, ownerId);
        assert.equal(first.mode % 0o1000, 0o640);
        operations.restoreMissingProductionLock(lock, owner);
        assert.equal(statSync(lock).ino, first.ino);
        operations.withProductionLock(() => assert.equal(statSync(lock).ino, first.ino), lock);
    },
);

void test('oversized diagnostic evidence fails before any retention can start', () => {
    assert.throws(() => operations.encodeBeforeReport({ data: 'x'.repeat(18000) }), /evidence limit/u);
});

function controlledDiagnosticFixture(prefix) {
    const directory = path.join(
        repositoryRoot,
        'reports/order-recovery-release-20261011/release-coverage/control-fixtures',
    );
    mkdirSync(directory, { recursive: true });
    return mkdtempSync(path.join(directory, prefix));
}

function errorLogFixture(t, contents = '') {
    const root = controlledDiagnosticFixture('order-error-');
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const file = path.join(root, 'error.log');
    writeFileSync(file, contents);
    return { root, file };
}

void test('diagnose reads only the two fixed error logs and makes no screenshot-correlation claim', () => {
    const reads = [];
    const summary = orderErrorSummary.inspectRecentOrderErrors(file => {
        reads.push(file);
        return { status: 'missing' };
    });
    assert.deepEqual(reads, [
        '/home/ubuntu/.pm2/logs/vendure-api-error.log',
        '/home/ubuntu/.pm2/logs/vendure-worker-error.log',
    ]);
    assert.equal(summary.maxBytesPerFile, 128 * 1024);
    assert.equal(summary.countsAreMatchingLogLines, true);
    assert.equal(summary.screenshotCorrelation, 'not-established');
    const source = readFileSync(path.join(repositoryRoot, 'deploy/production-operations.cjs'), 'utf8');
    assert.match(
        source,
        new RegExp(
            String.raw`request\.operation === 'diagnose'\s*\?\s*\{\s*recentOrderErrorSummary:\s*` +
                String.raw`require\('\.\/production-order-error-summary\.cjs'\)\.inspectRecentOrderErrors\(\)` +
                String.raw`,\s*publicDocumentLatency:\s*require\('\.\/production-order-error-summary\.cjs'\)\.inspectPublicDocumentRequests\(\)` +
                String.raw`,?\s*\}\s*:\s*\{\s*\}`,
            'u',
        ),
    );
});

void test('diagnostic transport compacts whitespace without dropping evidence or raising the SSM ceiling', () => {
    const report = {
        observations: Array.from({ length: 200 }, () => ({
            status: 'available',
            elapsed: 10,
            details: { result: 'ok' },
        })),
    };
    assert.ok(Buffer.byteLength(JSON.stringify({ stage: 'before', ...report }, null, 2)) > 18000);
    const encoded = operations.encodeBeforeReport(report);
    assert.ok(Buffer.byteLength(encoded) <= 18000);
    assert.deepEqual(JSON.parse(encoded), { stage: 'before', ...report });
    assert.throws(() => operations.encodeBeforeReport({ data: 'x'.repeat(18000) }), /SSM evidence limit/u);
});

void test('error summaries strip private values and dynamic messages, cap categories and permit only shipped frames', t => {
    const secret = 'PRIVATE-ORDER-123 customer@example.invalid token=PRIVATE-TOKEN';
    const known = 'packages/core/dist/service/services/order.service.js';
    const frames = Array.from(
        { length: 7 },
        (_, index) => `    at PRIVATE-CUSTOMER (/private/PRIVATE-TOKEN/${known}:${index + 1}:3)`,
    );
    const contents = [
        `OrderModificationError ${secret}`,
        `InsufficientStockError ${secret}`,
        `PaymentFailedError ${secret}`,
        `QueryFailedError ${secret}`,
        `TypeError ${secret}`,
        '    at Object.call (/runtime/packages/core/src/PRIVATE-ORDER-123.ts:1:2)',
        '    at Object.call (/runtime/packages/core/src/../PRIVATE-TOKEN.ts:1:2)',
        '    at Object.call (/runtime/packages/unapproved/src/private.ts:1:2)',
        ...frames,
    ].join('\n');
    const f = errorLogFixture(t, contents);
    const before = statSync(f.file);
    const summary = orderErrorSummary.summarizeRecentOrderErrors(f.file);
    assert.equal(summary.status, 'available');
    assert.equal(summary.modifiedAt, before.mtime.toISOString());
    assert.equal(summary.categories.length, 5);
    assert.ok(summary.categories.every(value => value.count === 1));
    assert.equal(summary.frames.length, 5);
    assert.deepEqual(summary.frames[0], { file: known, line: 1, column: 3 });
    assert.doesNotMatch(JSON.stringify(summary), /PRIVATE|customer@|token=|Object\.call|private\.ts/u);
    assert.equal(readFileSync(f.file, 'utf8'), contents);
    assert.equal(statSync(f.file).mtimeMs, before.mtimeMs);
});

void test('public transport diagnostics read one fixed ingress log and expose no private fields', t => {
    const reads = [];
    const inspected = orderErrorSummary.inspectPublicDocumentRequests(file => {
        reads.push(file);
        return { status: 'missing' };
    });
    assert.deepEqual(reads, ['/var/log/nginx/moyao-storefront-access.log']);
    assert.equal(inspected.maxBytes, 8 * 1024 * 1024);
    const row = {
        time: '2026-10-25T19:25:00Z',
        method: 'GET',
        path: '/zh/',
        status: 499,
        request_time: '10.001',
        upstream_response_time: '0.010, 10.000',
        host: 'PRIVATE-HOST',
        remote_addr: 'PRIVATE-IP',
        query: 'token=PRIVATE-TOKEN',
        cookie: 'PRIVATE-COOKIE',
        request_id: 'PRIVATE-ID',
    };
    const f = errorLogFixture(
        t,
        [
            'invalid PRIVATE-LOG',
            JSON.stringify(row),
            JSON.stringify({ ...row, path: '/storefront/html' }),
            JSON.stringify({ ...row, path: '/customer/PRIVATE-CUSTOMER' }),
            JSON.stringify({ ...row, method: 'POST' }),
            JSON.stringify({ ...row, time: 'PRIVATE-INVALID-TIME' }),
        ].join('\n'),
    );
    const before = statSync(f.file);
    const summary = orderErrorSummary.summarizePublicDocumentRequests(f.file);
    assert.equal(summary.matchingRequests, 2);
    assert.ok(summary.latest.some(item => item.path === '/storefront/html'));
    assert.deepEqual(summary.slowest[0], {
        at: '2026-10-25T19:25:00.000Z',
        path: '/zh/',
        status: 499,
        seconds: 10.001,
        upstreamSeconds: 10,
    });
    assert.doesNotMatch(JSON.stringify(summary), /PRIVATE|token=|cookie|remote_addr|request_id/u);
    assert.equal(statSync(f.file).mtimeMs, before.mtimeMs);
});

void test('public transport evidence keeps the slowest and latest bounds and refuses links', t => {
    const f = errorLogFixture(
        t,
        Array.from({ length: 50 }, (_, index) =>
            JSON.stringify({
                time: new Date(Date.UTC(2026, 9, 25, 19, 0, index)).toISOString(),
                method: 'HEAD',
                path: '/health',
                status: 200,
                request_time: String(index),
                upstream_response_time: '-',
            }),
        ).join('\n'),
    );
    const result = orderErrorSummary.summarizePublicDocumentRequests(f.file);
    assert.equal(result.matchingRequests, 50);
    assert.equal(result.slowest.length, 20);
    assert.equal(result.latest.length, 20);
    assert.equal(result.slowest[0].seconds, 49);
    assert.equal(result.latest[0].seconds, 30);
    assert.equal(result.latest[0].upstreamSeconds, null);
    const link = path.join(f.root, 'link.log');
    symlinkSync(f.file, link);
    assert.deepEqual(orderErrorSummary.summarizePublicDocumentRequests(link), { status: 'symlink-refused' });
});

void test('error summaries read at most the last 128 KiB and discard the first partial record', t => {
    const f = errorLogFixture(
        t,
        'OrderModificationError OLD-PRIVATE\n' + 'x'.repeat(128 * 1024) + '\nTypeError RECENT-PRIVATE\n',
    );
    const summary = orderErrorSummary.summarizeRecentOrderErrors(f.file);
    assert.equal(summary.status, 'available');
    assert.equal(summary.bytesInspected, 128 * 1024);
    assert.equal(summary.truncated, true);
    assert.deepEqual(summary.categories, [{ category: 'INTERNAL_ERROR', count: 1 }]);
    assert.doesNotMatch(JSON.stringify(summary), /PRIVATE/u);
});

void test('error summaries distinguish empty and missing files, refuse symlinks and avoid non-file reads', t => {
    const f = errorLogFixture(t);
    assert.equal(orderErrorSummary.summarizeRecentOrderErrors(f.file).status, 'empty');
    assert.equal(
        orderErrorSummary.summarizeRecentOrderErrors(path.join(f.root, 'missing.log')).status,
        'missing',
    );
    const link = path.join(f.root, 'symlink.log');
    symlinkSync(f.file, link);
    assert.deepEqual(orderErrorSummary.summarizeRecentOrderErrors(link), { status: 'symlink-refused' });
    assert.deepEqual(orderErrorSummary.summarizeRecentOrderErrors(f.root), { status: 'not-regular-file' });
    assert.deepEqual(orderErrorSummary.summarizeRecentOrderErrors({ secret: 'PRIVATE-TOKEN' }), {
        status: 'unavailable',
    });
});

void test('deployment cache cleanup is reviewed, source-pinned and limited to planned directories', t => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'vendure-deployment-caches-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const canonicalRoot = realpathSync(root);
    const cacheA = path.join(canonicalRoot, 'node_modules');
    const cacheB = path.join(canonicalRoot, 'bun-cache');
    mkdirSync(cacheA);
    mkdirSync(cacheB);
    writeFileSync(path.join(cacheA, 'package'), 'a');
    writeFileSync(path.join(cacheB, 'package'), 'b');
    const inspectedRepositorySha = 'c'.repeat(40);
    let ancestryChecks = 0;
    const inspect = () =>
        operations.inspectDeploymentCacheCleanup(sourceSha, {
            directories: [
                { label: 'repository-node-modules', directory: cacheA },
                { label: 'bun-install-cache', directory: cacheB },
            ],
            inspectRepository: () => ({
                status: 'ok',
                head: inspectedRepositorySha,
                originMainMatchesOperationsSource: true,
                trackedClean: true,
            }),
            inspectRuntime: () => ({
                markerSha: 'b'.repeat(40),
                currentRuntime: path.join(canonicalRoot, 'runtime'),
            }),
            assertRepositoryRevision: (before, after) => {
                ancestryChecks++;
                assert.equal(before, inspectedRepositorySha);
                assert.equal(after, sourceSha);
            },
            sizeDirectory: () => 128,
        });
    const plan = inspect();
    assert.equal(ancestryChecks, 1);
    assert.equal(plan.repositorySha, inspectedRepositorySha);
    assert.equal(plan.totalKib, 256);
    assert.deepEqual(
        plan.candidates.map(candidate => candidate.directory),
        [cacheA, cacheB],
    );
    const request = operations.validateRequest({
        OPS_OPERATION: 'apply-deployment-cache-cleanup-reviewed',
        OPS_SOURCE_SHA: sourceSha,
        OPS_EXPECTED_PLAN_SHA256: operations.planDigest(plan, sourceSha),
    });
    const removed = [];
    operations.applyDeploymentCacheCleanup(request, {
        inspect,
        remove: directory => removed.push(directory),
    });
    assert.equal(ancestryChecks, 3);
    assert.deepEqual(removed, [cacheA, cacheB]);
    assert.throws(() =>
        operations.applyDeploymentCacheCleanup(
            { ...request, expectedPlanSha256: 'f'.repeat(64) },
            { inspect, remove: () => assert.fail('must not remove') },
        ),
    );
});

void test('APT archive cleanup is source-pinned and refuses an altered or empty plan', t => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'vendure-apt-archives-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const directory = realpathSync(root);
    writeFileSync(path.join(directory, 'test-package.deb'), 'reclaimable package archive');
    const inspect = () =>
        operations.inspectAptArchiveCleanup(sourceSha, {
            cacheDirectory: directory,
            inspectRepository: () => ({
                status: 'ok',
                head: sourceSha,
                originMainMatchesOperationsSource: true,
                trackedClean: true,
            }),
            inspectRuntime: () => ({
                markerSha: 'b'.repeat(40),
                currentRuntime: path.join(directory, '..', 'runtime'),
            }),
            assertRepositoryRevision: (observed, expected) => assert.equal(observed, expected),
            sizeDirectory: () => 24,
        });
    const plan = inspect();
    assert.equal(plan.schema, 'vendure-apt-archive-cleanup');
    assert.deepEqual(plan.candidates, [{ label: 'apt-package-archives', directory, sizeKib: 24 }]);
    const request = operations.validateRequest({
        OPS_OPERATION: 'apply-apt-archive-cleanup-reviewed',
        OPS_SOURCE_SHA: sourceSha,
        OPS_EXPECTED_PLAN_SHA256: operations.planDigest(plan, sourceSha),
    });
    const cleaned = [];
    operations.applyAptArchiveCleanup(request, { inspect, clean: cachePath => cleaned.push(cachePath) });
    assert.deepEqual(cleaned, [directory]);
    assert.throws(() =>
        operations.applyAptArchiveCleanup(
            { ...request, expectedPlanSha256: 'f'.repeat(64) },
            { inspect, clean: () => assert.fail('must not clean') },
        ),
    );
    assert.throws(() =>
        operations.applyAptArchiveCleanup(request, {
            inspect: () => ({ ...plan, candidates: [], totalKib: 0 }),
            clean: () => assert.fail('must not clean'),
        }),
    );
});

void test('APT metadata cleanup removes only the two reviewed generated files', t => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'vendure-apt-metadata-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const directory = realpathSync(root);
    const packageCache = path.join(directory, 'pkgcache.bin');
    const sourceCache = path.join(directory, 'srcpkgcache.bin');
    const sentinel = path.join(directory, 'sources.list');
    writeFileSync(packageCache, 'p'.repeat(12 * 1024));
    writeFileSync(sourceCache, 's'.repeat(5 * 1024));
    writeFileSync(sentinel, 'preserve');
    const inspect = () =>
        operations.inspectAptMetadataCleanup(sourceSha, {
            cacheDirectory: directory,
            inspectRepository: () => ({
                status: 'ok',
                head: sourceSha,
                originMainMatchesOperationsSource: true,
                trackedClean: true,
            }),
            inspectRuntime: () => ({
                markerSha: 'b'.repeat(40),
                currentRuntime: path.join(directory, '..', 'runtime'),
            }),
            assertRepositoryRevision: (observed, expected) => assert.equal(observed, expected),
        });
    const plan = inspect();
    assert.deepEqual(
        plan.candidates.map(candidate => candidate.file),
        [packageCache, sourceCache],
    );
    assert.equal(plan.totalKib, 17);
    const request = operations.validateRequest({
        OPS_OPERATION: 'apply-apt-metadata-cleanup-reviewed',
        OPS_SOURCE_SHA: sourceSha,
        OPS_EXPECTED_PLAN_SHA256: operations.planDigest(plan, sourceSha),
    });
    assert.throws(() =>
        operations.applyAptMetadataCleanup(
            { ...request, expectedPlanSha256: 'f'.repeat(64) },
            { inspect, remove: () => assert.fail('must not remove') },
        ),
    );
    operations.applyAptMetadataCleanup(request, { inspect, remove: file => rmSync(file) });
    assert.equal(existsSync(packageCache), false);
    assert.equal(existsSync(sourceCache), false);
    assert.equal(readFileSync(sentinel, 'utf8'), 'preserve');
    symlinkSync(sentinel, packageCache);
    assert.throws(inspect, /regular file/u);
});

void test('APT index cleanup preserves signed release metadata and refuses altered plans', t => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'vendure-apt-lists-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const directory = realpathSync(root);
    const packages = path.join(directory, 'ubuntu_dists_noble_main_binary-amd64_Packages.lz4');
    const release = path.join(directory, 'ubuntu_dists_noble_InRelease');
    const lock = path.join(directory, 'lock');
    const partial = path.join(directory, 'partial');
    writeFileSync(packages, 'p'.repeat(8192));
    writeFileSync(release, 'signed release');
    writeFileSync(lock, '');
    mkdirSync(partial);
    const inspect = () =>
        operations.inspectAptListsCleanup(sourceSha, {
            listsDirectory: directory,
            inspectRepository: () => ({
                status: 'ok',
                head: sourceSha,
                originMainMatchesOperationsSource: true,
                trackedClean: true,
            }),
            inspectRuntime: () => ({
                markerSha: 'b'.repeat(40),
                currentRuntime: path.join(root, '..', 'runtime'),
            }),
            assertRepositoryRevision: (observed, expected) => assert.equal(observed, expected),
        });
    const plan = inspect();
    assert.deepEqual(
        plan.candidates.map(candidate => candidate.file),
        [packages],
    );
    assert.deepEqual(
        plan.protectedFiles.map(candidate => candidate.file),
        [lock, release],
    );
    const request = operations.validateRequest({
        OPS_OPERATION: 'apply-apt-lists-cleanup-reviewed',
        OPS_SOURCE_SHA: sourceSha,
        OPS_EXPECTED_PLAN_SHA256: operations.planDigest(plan, sourceSha),
    });
    assert.throws(() =>
        operations.applyAptListsCleanup(
            { ...request, expectedPlanSha256: 'f'.repeat(64) },
            { inspect, clean: () => assert.fail('must not clean') },
        ),
    );
    operations.applyAptListsCleanup(request, { inspect, clean: () => rmSync(packages) });
    assert.equal(existsSync(packages), false);
    assert.equal(readFileSync(release, 'utf8'), 'signed release');
    assert.equal(existsSync(lock), true);
    writeFileSync(path.join(partial, 'download'), 'unfinished');
    assert.throws(inspect, /transfer is in progress/u);
    rmSync(path.join(partial, 'download'));
    symlinkSync(release, packages);
    assert.throws(inspect, /regular file/u);
});

void test('Snap cache cleanup reviews only unlinked downloads and preserves installed revisions', t => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'vendure-snap-cache-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    mkdirSync(path.join(root, 'cache'));
    const directory = realpathSync(path.join(root, 'cache'));
    const downloaded = path.join(directory, 'download-digest');
    const installed = path.join(root, 'installed.snap');
    const linkedCache = path.join(directory, 'installed-digest');
    writeFileSync(downloaded, 'd'.repeat(8192));
    writeFileSync(installed, 'i'.repeat(8192));
    linkSync(installed, linkedCache);
    const inspect = () =>
        operations.inspectSnapCacheCleanup(sourceSha, {
            cacheDirectory: directory,
            inspectRepository: () => ({
                status: 'ok',
                head: sourceSha,
                originMainMatchesOperationsSource: true,
                trackedClean: true,
            }),
            inspectRuntime: () => ({ markerSha: 'b'.repeat(40), currentRuntime: path.join(root, 'runtime') }),
            assertRepositoryRevision: (observed, expected) => assert.equal(observed, expected),
        });
    const plan = inspect();
    assert.deepEqual(
        plan.candidates.map(candidate => candidate.file),
        [downloaded],
    );
    assert.ok(plan.totalKib > 0);
    const request = operations.validateRequest({
        OPS_OPERATION: 'apply-snap-cache-cleanup-reviewed',
        OPS_SOURCE_SHA: sourceSha,
        OPS_EXPECTED_PLAN_SHA256: operations.planDigest(plan, sourceSha),
    });
    assert.throws(() =>
        operations.applySnapCacheCleanup(
            { ...request, expectedPlanSha256: 'f'.repeat(64) },
            { inspect, remove: () => assert.fail('must not remove') },
        ),
    );
    operations.applySnapCacheCleanup(request, { inspect, remove: file => rmSync(file) });
    assert.equal(existsSync(downloaded), false);
    assert.equal(existsSync(linkedCache), true);
    assert.equal(existsSync(installed), true);
    symlinkSync(installed, downloaded);
    assert.throws(inspect, /regular file/u);
});

void test('a failing PM2 command cannot leak its stderr or error message', t => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'vendure-pm2-redaction-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const sentinel = 'FAKE_SECRET_MUST_NOT_BE_LOGGED';
    writeFileSync(path.join(root, 'pm2'), `#!/bin/sh\nprintf '${sentinel}' >&2\nexit 1\n`, { mode: 0o700 });
    writeFileSync(path.join(root, 'sudo'), `#!/bin/sh\nprintf '${sentinel}' >&2\nexit 1\n`, { mode: 0o700 });
    const modulePath = JSON.stringify(require.resolve('../../../deploy/production-operations.cjs'));
    const script = `try { require(${modulePath}).inspectProductionReleases(); }
        catch (error) { process.stderr.write(error.message); process.exitCode = 1; }`;
    const result = spawnSync(process.execPath, ['-e', script], {
        encoding: 'utf8',
        env: { ...process.env, PATH: root },
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /PM2 snapshot unavailable/u);
    assert.equal(`${result.stdout}${result.stderr}`.includes(sentinel), false);
});

function fixture(t) {
    const root = mkdtempSync(path.join(os.tmpdir(), 'vendure-production-operations-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const releasesDir = path.join(root, 'releases');
    mkdirSync(releasesDir);
    const releases = [1, 2, 3, 4, 5].map(index => `${String(index).repeat(40)}-${index * 100}-1-linux-x64`);
    for (const name of releases) {
        mkdirSync(path.join(releasesDir, name));
        writeFileSync(path.join(releasesDir, `${name}.tar.gz`), 'fixture archive');
    }
    const currentRuntime = path.join(releasesDir, releases[3]);
    const currentPointer = path.join(root, 'current');
    symlinkSync(currentRuntime, currentPointer);
    writeFileSync(path.join(releasesDir, 'current-sha'), '4'.repeat(40));
    const inspect = () =>
        retention.inspectReleaseState({
            releasesDir,
            currentPointer,
            pm2Processes: ['vendure-api', 'vendure-worker'].map(name => ({
                name,
                pm2_env: { status: 'online', pm_cwd: currentRuntime },
            })),
        });
    const request = operations.validateRequest({
        OPS_OPERATION: 'retain-reviewed',
        OPS_SOURCE_SHA: sourceSha,
        OPS_EXPECTED_PLAN_SHA256: operations.planDigest(inspect(), sourceSha),
    });
    return { root, releasesDir, releases, inspect, request };
}

void test('diagnostics are the default; unknown commands and unreviewed retention fail closed', () => {
    assert.equal(operations.validateRequest({ OPS_SOURCE_SHA: sourceSha }).operation, 'diagnose');
    assert.throws(() => operations.validateRequest({ OPS_SOURCE_SHA: sourceSha, OPS_OPERATION: 'shell' }));
    assert.throws(() =>
        operations.validateRequest({ OPS_SOURCE_SHA: sourceSha, OPS_OPERATION: 'retain-reviewed' }),
    );
    assert.throws(() => operations.validateRequest({ OPS_SOURCE_SHA: 'main' }));
    assert.throws(() =>
        operations.validateRequest({ OPS_SOURCE_SHA: sourceSha, OPS_EXPECTED_PLAN_SHA256: 'a'.repeat(64) }),
    );
    assert.equal(
        operations.validateRequest({
            OPS_SOURCE_SHA: sourceSha,
            OPS_OPERATION: 'plan-deployment-cache-cleanup',
        }).operation,
        'plan-deployment-cache-cleanup',
    );
});

void test('offsite file-backup configuration plans are read-only and writes require a reviewed hash', () => {
    assert.equal(
        operations.validateRequest({
            OPS_SOURCE_SHA: sourceSha,
            OPS_OPERATION: 'plan-offsite-file-backup-config',
        }).operation,
        'plan-offsite-file-backup-config',
    );
    assert.throws(() =>
        operations.validateRequest({
            OPS_SOURCE_SHA: sourceSha,
            OPS_OPERATION: 'plan-offsite-file-backup-config',
            OPS_EXPECTED_PLAN_SHA256: 'b'.repeat(64),
        }),
    );
    assert.throws(() =>
        operations.validateRequest({
            OPS_SOURCE_SHA: sourceSha,
            OPS_OPERATION: 'apply-offsite-file-backup-config-reviewed',
        }),
    );
    assert.equal(
        operations.validateRequest({
            OPS_SOURCE_SHA: sourceSha,
            OPS_OPERATION: 'apply-offsite-file-backup-config-reviewed',
            OPS_EXPECTED_PLAN_SHA256: 'b'.repeat(64),
        }).expectedPlanSha256,
        'b'.repeat(64),
    );
});

void test('reviewed offsite file-backup configuration preserves secrets and file metadata', t => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'vendure-offsite-file-backup-config-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const environmentFile = path.join(root, '.env');
    writeFileSync(
        environmentFile,
        [
            'SECRET_TOKEN=keep-me',
            'VENDURE_REQUIRE_OFFSITE_FILE_BACKUP=false',
            'VENDURE_FILE_BACKUP_S3_URI=',
            '',
        ].join('\n'),
        { mode: 0o640 },
    );
    chmodSync(environmentFile, 0o640);
    const before = statSync(environmentFile);
    const policyChecks = [];
    const verifyPolicy = (uri, retentionDays) => {
        policyChecks.push({ uri, retentionDays });
        return true;
    };
    const plan = operations.inspectOffsiteFileBackupConfig(sourceSha, {
        environmentFile,
        verifyPolicy,
    });
    assert.deepEqual(plan.changes, [
        'VENDURE_REQUIRE_OFFSITE_FILE_BACKUP',
        'VENDURE_FILE_BACKUP_S3_URI',
        'VENDURE_FILE_BACKUP_S3_RETENTION_DAYS',
    ]);
    assert.equal(plan.destination, 's3://yunqiao-vendure-prod-backup-098208446664-apne1/files');
    assert.equal(plan.retentionDays, 30);
    assert.equal(JSON.stringify(plan).includes('keep-me'), false);

    const request = operations.validateRequest({
        OPS_SOURCE_SHA: sourceSha,
        OPS_OPERATION: 'apply-offsite-file-backup-config-reviewed',
        OPS_EXPECTED_PLAN_SHA256: operations.planDigest(plan, sourceSha),
    });
    const result = operations.applyOffsiteFileBackupConfig(request, {
        environmentFile,
        verifyPolicy,
    });
    assert.equal(result.changed, true);
    const contents = readFileSync(environmentFile, 'utf8');
    assert.match(contents, /^SECRET_TOKEN=keep-me$/mu);
    assert.match(contents, /^VENDURE_REQUIRE_OFFSITE_FILE_BACKUP=true$/mu);
    assert.match(
        contents,
        /^VENDURE_FILE_BACKUP_S3_URI=s3:\/\/yunqiao-vendure-prod-backup-098208446664-apne1\/files$/mu,
    );
    assert.match(contents, /^VENDURE_FILE_BACKUP_S3_RETENTION_DAYS=30$/mu);
    const after = statSync(environmentFile);
    assert.equal(after.mode % 0o1000, before.mode % 0o1000);
    assert.equal(after.uid, before.uid);
    assert.equal(after.gid, before.gid);
    assert.ok(policyChecks.length >= 4);

    const completedPlan = operations.inspectOffsiteFileBackupConfig(sourceSha, {
        environmentFile,
        verifyPolicy,
    });
    assert.deepEqual(completedPlan.changes, []);
    const unchanged = operations.applyOffsiteFileBackupConfig(
        {
            ...request,
            expectedPlanSha256: operations.planDigest(completedPlan, sourceSha),
        },
        { environmentFile, verifyPolicy },
    );
    assert.equal(unchanged.changed, false);
});

void test('reviewed ID backend cutover appends the local origin and updates mailbox/2FA endpoints without leaking secrets', t => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'vendure-id-backend-cutover-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const environmentFile = path.join(root, '.env');
    writeFileSync(
        environmentFile,
        [
            'GPT_RECHARGE_ENCRYPTION_KEY=0123456789abcdef',
            'GPT_RECHARGE_ALLOWED_ORIGINS=https://54-249-61-238.sslip.io',
            '',
        ].join('\n'),
        { mode: 0o640 },
    );
    const plan = operations.inspectIdBackendCutover(sourceSha, { environmentFile });
    assert.deepEqual(plan.changes, [
        'GPT_RECHARGE_ALLOWED_ORIGINS',
        'ICLOUD_MANAGED_MAILBOX_QUERY_URL',
        'ID_MANAGED_TOTP_QUERY_URL',
    ]);
    assert.equal(JSON.stringify(plan).includes('0123456789abcdef'), false);

    const request = operations.validateRequest({
        OPS_SOURCE_SHA: sourceSha,
        OPS_OPERATION: 'apply-id-backend-cutover-reviewed',
        OPS_EXPECTED_PLAN_SHA256: operations.planDigest(plan, sourceSha),
    });
    const result = operations.applyIdBackendCutover(request, { environmentFile });
    assert.equal(result.changed, true);
    const contents = readFileSync(environmentFile, 'utf8');
    assert.match(contents, /^GPT_RECHARGE_ENCRYPTION_KEY=0123456789abcdef$/mu);
    assert.match(
        contents,
        /^GPT_RECHARGE_ALLOWED_ORIGINS=https:\/\/54-249-61-238\.sslip\.io,https:\/\/id-admin\.tail267bb6\.ts\.net$/mu,
    );
    assert.match(
        contents,
        /^ICLOUD_MANAGED_MAILBOX_QUERY_URL=https:\/\/id-admin\.tail267bb6\.ts\.net\/api\/public\/mailbox\/query$/mu,
    );
    assert.match(
        contents,
        /^ID_MANAGED_TOTP_QUERY_URL=https:\/\/id-admin\.tail267bb6\.ts\.net\/api\/public\/totp\/code$/mu,
    );
});

void test('offsite file-backup configuration rejects duplicate settings and symlinks', t => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'vendure-offsite-file-backup-invalid-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const environmentFile = path.join(root, '.env');
    writeFileSync(
        environmentFile,
        'VENDURE_REQUIRE_OFFSITE_FILE_BACKUP=false\nVENDURE_REQUIRE_OFFSITE_FILE_BACKUP=true\n',
    );
    assert.throws(
        () =>
            operations.inspectOffsiteFileBackupConfig(sourceSha, {
                environmentFile,
                verifyPolicy: () => true,
            }),
        /Duplicate production setting/u,
    );
    const link = path.join(root, '.env-link');
    symlinkSync(environmentFile, link);
    assert.throws(() =>
        operations.inspectOffsiteFileBackupConfig(sourceSha, {
            environmentFile: link,
            verifyPolicy: () => true,
        }),
    );
});

void test('reviewed archived-log cleanup excludes active logs and rejects a changed plan', t => {
    const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'vendure-archived-logs-')));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const journalRoot = path.join(root, 'journal');
    const machine = path.join(journalRoot, 'a'.repeat(32));
    const ssmRoot = path.join(root, 'ssm');
    mkdirSync(machine, { recursive: true });
    mkdirSync(ssmRoot);
    const archive = path.join(machine, 'system@archive.journal');
    const activeJournal = path.join(machine, 'system.journal');
    const rotated = path.join(ssmRoot, 'amazon-ssm-agent.log.1');
    const activeSsm = path.join(ssmRoot, 'amazon-ssm-agent.log');
    for (const file of [archive, activeJournal, rotated, activeSsm]) writeFileSync(file, 'log contents');
    const inspect = () =>
        operations.inspectArchivedLogCleanup(sourceSha, {
            journalRoot,
            hasOpenDescriptor: () => false,
            ssmRoot,
            inspectScope: () => ({ repositorySha: 'c'.repeat(40), runtimeSha: 'b'.repeat(40) }),
        });
    const plan = inspect();
    assert.equal(plan.repositorySha, 'c'.repeat(40));
    assert.deepEqual(
        plan.candidates.map(candidate => candidate.file),
        [rotated, archive].sort(),
    );
    assert.equal(
        plan.candidates.some(candidate => candidate.file === activeJournal),
        false,
    );
    assert.equal(
        plan.candidates.some(candidate => candidate.file === activeSsm),
        false,
    );
    const request = operations.validateRequest({
        OPS_OPERATION: 'apply-archived-log-cleanup-reviewed',
        OPS_SOURCE_SHA: sourceSha,
        OPS_EXPECTED_PLAN_SHA256: operations.planDigest(plan, sourceSha),
    });
    assert.throws(
        () =>
            operations.applyArchivedLogCleanup(
                { ...request, expectedPlanSha256: '0'.repeat(64) },
                { inspect },
            ),
        /changed/u,
    );
    let vacuumCalls = 0;
    operations.applyArchivedLogCleanup(request, {
        inspect,
        vacuum: () => {
            vacuumCalls += 1;
        },
    });
    assert.equal(vacuumCalls, 1);
    assert.equal(existsSync(rotated), false);
    assert.equal(existsSync(activeSsm), true);
    assert.equal(existsSync(activeJournal), true);
});

void test('archived-log plan rejects a symlinked rotated log', t => {
    const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'vendure-archived-log-link-')));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const ssmRoot = path.join(root, 'ssm');
    mkdirSync(ssmRoot);
    writeFileSync(path.join(root, 'source'), 'log contents');
    symlinkSync(path.join(root, 'source'), path.join(ssmRoot, 'amazon-ssm-agent.log.1'));
    assert.throws(() =>
        operations.inspectArchivedLogCleanup(sourceSha, {
            journalRoot: path.join(root, 'absent'),
            hasOpenDescriptor: () => false,
            ssmRoot,
            inspectScope: () => ({ repositorySha: sourceSha, runtimeSha: 'b'.repeat(40) }),
        }),
    );
});

void test('archived-log plan preserves numbered logs with open descriptors and open journal groups', t => {
    const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'vendure-open-logs-')));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const procRoot = path.join(root, 'proc');
    const descriptorRoot = path.join(procRoot, '123', 'fd');
    const journalRoot = path.join(root, 'journal');
    const machine = path.join(journalRoot, 'a'.repeat(32));
    const ssmRoot = path.join(root, 'ssm');
    mkdirSync(descriptorRoot, { recursive: true });
    mkdirSync(machine, { recursive: true });
    mkdirSync(ssmRoot);
    const openLog = path.join(ssmRoot, 'amazon-ssm-agent.log.5');
    const closedLog = path.join(ssmRoot, 'amazon-ssm-agent.log.4');
    const openJournal = path.join(machine, 'system@open.journal');
    const closedJournal = path.join(machine, 'system@closed.journal');
    for (const file of [openLog, closedLog, openJournal, closedJournal]) writeFileSync(file, 'fixture');
    symlinkSync(openLog, path.join(descriptorRoot, '5'));
    symlinkSync(openJournal, path.join(descriptorRoot, '6'));
    assert.equal(operations.hasOpenFileDescriptor(openLog, procRoot), true);
    assert.equal(operations.hasOpenFileDescriptor(closedLog, procRoot), false);
    assert.throws(
        () => operations.hasOpenFileDescriptor(openLog, path.join(root, 'missing')),
        /Cannot verify/u,
    );
    const plan = operations.inspectArchivedLogCleanup(sourceSha, {
        journalRoot,
        ssmRoot,
        hasOpenDescriptor: file => operations.hasOpenFileDescriptor(file, procRoot),
        inspectScope: () => ({ repositorySha: sourceSha, runtimeSha: sourceSha }),
    });
    assert.deepEqual(
        plan.candidates.map(item => item.file),
        [closedLog],
    );
});

void test('reviewed file-backup cleanup keeps three local sets and requires verified offsite copies', t => {
    const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'vendure-file-backup-cleanup-')));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const environmentFile = path.join(root, '.env');
    writeFileSync(
        environmentFile,
        [
            'VENDURE_REQUIRE_OFFSITE_FILE_BACKUP=true',
            'VENDURE_FILE_BACKUP_S3_URI=s3://yunqiao-vendure-prod-backup-098208446664-apne1/files',
            'VENDURE_FILE_BACKUP_S3_RETENTION_DAYS=30',
            '',
        ].join('\n'),
        { mode: 0o600 },
    );
    const hash = file => createHash('sha256').update(readFileSync(file)).digest('hex');
    const archives = [];
    for (let day = 1; day <= 5; day++) {
        const name = `vendure-files-202609${String(day).padStart(2, '0')}T000000Z.tar.gz`;
        archives.push(name);
        writeFileSync(path.join(root, name), `archive-${day}`);
        writeFileSync(path.join(root, `${name}.manifest.json`), `{"day":${day}}\n`);
        writeFileSync(
            path.join(root, `${name}.sha256`),
            `${hash(path.join(root, name))}  ${name}\n${hash(path.join(root, `${name}.manifest.json`))}  ${name}.manifest.json\n`,
        );
    }
    const inspect = () =>
        operations.inspectFileBackupCleanup(sourceSha, {
            directory: root,
            environmentFile,
            inspectScope: () => ({ repositorySha: 'b'.repeat(40), runtimeSha: 'c'.repeat(40) }),
            verifyPolicy: () => true,
            hash,
            remote: file => ({ versionId: 'verified-version', sizeBytes: file.sizeBytes }),
            readRemoteChecksum: name => readFileSync(path.join(root, name)),
        });
    const plan = inspect();
    assert.deepEqual(plan.protectedNames, archives.slice(-3).reverse());
    assert.deepEqual(
        plan.candidates.map(candidate => candidate.name),
        archives.slice(0, 2).reverse(),
    );
    assert.equal(plan.blocked.length, 0);
    const request = operations.validateRequest({
        OPS_OPERATION: 'apply-file-backup-cleanup-reviewed',
        OPS_SOURCE_SHA: sourceSha,
        OPS_EXPECTED_PLAN_SHA256: operations.planDigest(plan, sourceSha),
    });
    assert.throws(
        () =>
            operations.applyFileBackupCleanup(
                { ...request, expectedPlanSha256: '0'.repeat(64) },
                { inspect },
            ),
        /changed/u,
    );
    operations.applyFileBackupCleanup(request, { inspect });
    for (const name of archives.slice(0, 2)) assert.equal(existsSync(path.join(root, name)), false);
    for (const name of archives.slice(-3)) assert.equal(existsSync(path.join(root, name)), true);
});

void test('release preflight and postflight accept only a reviewed Channel scope', () => {
    assert.deepEqual(
        operations.validateRequest({
            OPS_OPERATION: 'preflight-release',
            OPS_SOURCE_SHA: sourceSha,
            OPS_EXPECTED_CHANNEL_CODES: '__default_channel__,my-malaysia',
        }),
        {
            operation: 'preflight-release',
            sourceSha,
            expectedPlanSha256: '',
            expectedChannelCodes: '__default_channel__,my-malaysia',
            expectedRuntimeSha: '',
        },
    );
    assert.equal(
        operations.validateRequest({
            OPS_OPERATION: 'postflight-release',
            OPS_SOURCE_SHA: sourceSha,
            OPS_EXPECTED_CHANNEL_CODES: 'my-malaysia',
        }).operation,
        'postflight-release',
    );
    assert.throws(() =>
        operations.validateRequest({
            OPS_OPERATION: 'diagnose',
            OPS_SOURCE_SHA: sourceSha,
            OPS_EXPECTED_CHANNEL_CODES: 'my-malaysia',
        }),
    );
    assert.throws(() =>
        operations.validateRequest({
            OPS_OPERATION: 'preflight-release',
            OPS_SOURCE_SHA: sourceSha,
            OPS_EXPECTED_CHANNEL_CODES: 'my-malaysia;id',
        }),
    );
});

void test('key backup plans and verification are read-only; key writes require a reviewed hash', () => {
    for (const operation of [
        'plan-two-factor-backup',
        'verify-two-factor-backup',
        'verify-security-dependencies',
        'inspect-storefront-config',
    ]) {
        assert.equal(
            operations.validateRequest({
                OPS_SOURCE_SHA: sourceSha,
                OPS_OPERATION: operation,
                ...(operation === 'verify-security-dependencies'
                    ? { OPS_EXPECTED_RUNTIME_SHA: 'b'.repeat(40) }
                    : {}),
            }).operation,
            operation,
        );
        assert.throws(() =>
            operations.validateRequest({
                OPS_SOURCE_SHA: sourceSha,
                OPS_OPERATION: operation,
                ...(operation === 'verify-security-dependencies'
                    ? { OPS_EXPECTED_RUNTIME_SHA: 'b'.repeat(40) }
                    : {}),
                OPS_EXPECTED_PLAN_SHA256: 'b'.repeat(64),
            }),
        );
    }
    assert.throws(() =>
        operations.validateRequest({
            OPS_SOURCE_SHA: sourceSha,
            OPS_OPERATION: 'backup-two-factor-reviewed',
        }),
    );
    assert.equal(
        operations.validateRequest({
            OPS_SOURCE_SHA: sourceSha,
            OPS_OPERATION: 'backup-two-factor-reviewed',
            OPS_EXPECTED_PLAN_SHA256: 'b'.repeat(64),
        }).expectedPlanSha256,
        'b'.repeat(64),
    );
});

void test('security verification binds the reviewed runtime independently of the latest control source', () => {
    const runtimeSha = 'b'.repeat(40);
    const request = operations.validateRequest({
        OPS_SOURCE_SHA: sourceSha,
        OPS_OPERATION: 'verify-security-dependencies',
        OPS_EXPECTED_RUNTIME_SHA: runtimeSha,
    });
    const plan = { markerSha: runtimeSha, currentRuntime: '/synthetic/runtime' };
    const stages = [];
    const result = operations.runRuntimeSecurityVerification(request, {
        inspect: () => ({ ...plan }),
        health: () => {
            stages.push('health');
            return { status: 'ok', output: 'Result=success\nExecMainStatus=0\nActiveState=inactive' };
        },
        verify: runtime => {
            assert.equal(runtime, plan.currentRuntime);
            stages.push('verify');
            return { status: 'passed' };
        },
    });
    assert.deepEqual(result, { status: 'passed', sourceSha, runtimeSha });
    assert.deepEqual(stages, ['health', 'verify', 'health']);
    assert.throws(() =>
        operations.validateRequest({
            OPS_SOURCE_SHA: sourceSha,
            OPS_OPERATION: 'verify-security-dependencies',
        }),
    );
    let verified = false;
    assert.throws(
        () =>
            operations.runRuntimeSecurityVerification(request, {
                inspect: () => ({ ...plan, markerSha: 'c'.repeat(40) }),
                verify: () => {
                    verified = true;
                },
            }),
        /runtime SHA changed/,
    );
    assert.equal(verified, false);
});

void test('security verification rejects runtime changes and checks health after a failed probe', () => {
    const request = {
        operation: 'verify-security-dependencies',
        sourceSha,
        expectedRuntimeSha: 'b'.repeat(40),
    };
    const plan = { markerSha: request.expectedRuntimeSha, currentRuntime: '/synthetic/runtime' };
    const healthy = () => ({
        status: 'ok',
        output: 'Result=success\nExecMainStatus=0\nActiveState=inactive',
    });
    let reads = 0;
    assert.throws(
        () =>
            operations.runRuntimeSecurityVerification(request, {
                inspect: () => (++reads === 1 ? plan : { ...plan, currentRuntime: '/changed/runtime' }),
                health: healthy,
                verify: () => ({ status: 'passed' }),
            }),
        /release state changed/,
    );
    let healthChecks = 0;
    assert.throws(
        () =>
            operations.runRuntimeSecurityVerification(request, {
                inspect: () => plan,
                health: () => {
                    healthChecks++;
                    return healthy();
                },
                verify: () => {
                    throw new Error('synthetic failed dependency');
                },
            }),
        /synthetic failed dependency/,
    );
    assert.equal(healthChecks, 2);
    assert.throws(
        () =>
            operations.runRuntimeSecurityVerification(request, {
                inspect: () => plan,
                health: () => ({
                    status: 'ok',
                    output: 'Result=failed\nExecMainStatus=1\nActiveState=failed',
                }),
                verify: () => {
                    throw new Error('probe must not run');
                },
            }),
        /health check is not successful/,
    );
});

void test('store isolation audit requires one exact runtime SHA and rejects it for every other operation', () => {
    const runtimeSha = 'b'.repeat(40);
    assert.deepEqual(
        operations.validateRequest({
            OPS_OPERATION: 'audit-store-isolation-data',
            OPS_SOURCE_SHA: sourceSha,
            OPS_EXPECTED_RUNTIME_SHA: runtimeSha,
        }),
        {
            operation: 'audit-store-isolation-data',
            sourceSha,
            expectedPlanSha256: '',
            expectedChannelCodes: '',
            expectedRuntimeSha: runtimeSha,
        },
    );
    assert.throws(() =>
        operations.validateRequest({
            OPS_OPERATION: 'audit-store-isolation-data',
            OPS_SOURCE_SHA: sourceSha,
        }),
    );
    assert.throws(() =>
        operations.validateRequest({
            OPS_OPERATION: 'diagnose',
            OPS_SOURCE_SHA: sourceSha,
            OPS_EXPECTED_RUNTIME_SHA: runtimeSha,
        }),
    );
});

void test('administrator and product readiness audit requires a pinned runtime and one positive product ID', () => {
    const runtimeSha = 'b'.repeat(40);
    const request = operations.validateRequest({
        OPS_OPERATION: 'audit-administrator-product-readiness',
        OPS_SOURCE_SHA: sourceSha,
        OPS_EXPECTED_RUNTIME_SHA: runtimeSha,
        OPS_PRODUCT_ID: '1',
    });
    assert.equal(request.productId, '1');
    assert.equal(request.expectedRuntimeSha, runtimeSha);
    for (const invalidProductId of ['', '0', '-1', '1;DROP TABLE product', 'abc']) {
        assert.throws(() =>
            operations.validateRequest({
                OPS_OPERATION: 'audit-administrator-product-readiness',
                OPS_SOURCE_SHA: sourceSha,
                OPS_EXPECTED_RUNTIME_SHA: runtimeSha,
                OPS_PRODUCT_ID: invalidProductId,
            }),
        );
    }
    assert.throws(() =>
        operations.validateRequest({
            OPS_OPERATION: 'audit-administrator-product-readiness',
            OPS_SOURCE_SHA: sourceSha,
            OPS_PRODUCT_ID: '1',
        }),
    );
    assert.throws(() =>
        operations.validateRequest({
            OPS_OPERATION: 'diagnose',
            OPS_SOURCE_SHA: sourceSha,
            OPS_PRODUCT_ID: '1',
        }),
    );
});

void test('database backup pins the reviewed runtime and preserves release and health state', () => {
    const runtimeSha = 'b'.repeat(40);
    const request = operations.validateRequest({
        OPS_OPERATION: 'backup-database',
        OPS_SOURCE_SHA: sourceSha,
        OPS_EXPECTED_RUNTIME_SHA: runtimeSha,
    });
    assert.deepEqual(request, {
        operation: 'backup-database',
        sourceSha,
        expectedPlanSha256: '',
        expectedChannelCodes: '',
        expectedRuntimeSha: runtimeSha,
    });
    assert.throws(() =>
        operations.validateRequest({
            OPS_OPERATION: 'backup-database',
            OPS_SOURCE_SHA: sourceSha,
        }),
    );
    assert.throws(() =>
        operations.validateRequest({
            OPS_OPERATION: 'backup-database',
            OPS_SOURCE_SHA: sourceSha,
            OPS_EXPECTED_RUNTIME_SHA: runtimeSha,
            OPS_EXPECTED_PLAN_SHA256: 'd'.repeat(64),
        }),
    );

    const release = { markerSha: runtimeSha, currentRuntime: '/runtime/current' };
    const health = { status: 'ok', output: 'Result=success\nExecMainStatus=0\nActiveState=inactive\n' };
    let backupCalls = 0;
    const result = operations.runDatabaseBackup(request, {
        inspect: () => ({ ...release }),
        health: () => ({ ...health }),
        backup: () => {
            backupCalls += 1;
            return {
                file: '/var/backups/vendure-mysql/vendure-20260920T080000Z.sql.gz',
                invocationId: 'a'.repeat(32),
                offsite: true,
            };
        },
    });

    assert.equal(backupCalls, 1);
    assert.equal(result.sourceSha, sourceSha);
    assert.equal(result.runtimeSha, runtimeSha);
    assert.equal(result.backup.offsite, true);
    assert.deepEqual(result.healthBefore, health);
    assert.deepEqual(result.healthAfter, health);
});

void test('production health snapshots wait for transient systemd states to settle', () => {
    let reads = 0;
    let waits = 0;
    const snapshot = operations.productionHealthSnapshot(
        () => {
            reads++;
            return {
                status: 'ok',
                output:
                    reads === 1
                        ? 'Result=success\nExecMainStatus=0\nActiveState=activating\n'
                        : 'Result=success\nExecMainStatus=0\nActiveState=inactive\n',
            };
        },
        () => {
            waits++;
        },
    );
    assert.equal(reads, 2);
    assert.equal(waits, 1);
    assert.match(snapshot.output, /^ActiveState=inactive$/mu);

    reads = 0;
    waits = 0;
    const stillTransient = operations.productionHealthSnapshot(
        () => {
            reads++;
            return {
                status: 'ok',
                output: 'Result=success\nExecMainStatus=0\nActiveState=activating\n',
            };
        },
        () => {
            waits++;
        },
    );
    assert.equal(reads, 10);
    assert.equal(waits, 9);
    assert.match(stillTransient.output, /^ActiveState=activating$/mu);
});

void test('order ownership backfill separates read-only planning from reviewed writes', () => {
    const runtimeSha = 'b'.repeat(40);
    assert.deepEqual(
        operations.validateRequest({
            OPS_OPERATION: 'plan-order-sales-ownership-backfill',
            OPS_SOURCE_SHA: sourceSha,
            OPS_EXPECTED_RUNTIME_SHA: runtimeSha,
        }),
        {
            operation: 'plan-order-sales-ownership-backfill',
            sourceSha,
            expectedPlanSha256: '',
            expectedChannelCodes: '',
            expectedRuntimeSha: runtimeSha,
        },
    );
    assert.equal(
        operations.validateRequest({
            OPS_OPERATION: 'apply-order-sales-ownership-backfill-reviewed',
            OPS_SOURCE_SHA: sourceSha,
            OPS_EXPECTED_RUNTIME_SHA: runtimeSha,
            OPS_EXPECTED_PLAN_SHA256: 'c'.repeat(64),
        }).expectedPlanSha256,
        'c'.repeat(64),
    );
    assert.throws(() =>
        operations.validateRequest({
            OPS_OPERATION: 'apply-order-sales-ownership-backfill-reviewed',
            OPS_SOURCE_SHA: sourceSha,
            OPS_EXPECTED_RUNTIME_SHA: runtimeSha,
        }),
    );
});

void test('MOYAO migration separates reviewed planning, apply and verification', () => {
    const runtimeSha = 'b'.repeat(40);
    assert.equal(
        operations.validateRequest({
            OPS_OPERATION: 'plan-moyao-default-store-migration',
            OPS_SOURCE_SHA: sourceSha,
            OPS_EXPECTED_RUNTIME_SHA: runtimeSha,
        }).operation,
        'plan-moyao-default-store-migration',
    );
    assert.equal(
        operations.validateRequest({
            OPS_OPERATION: 'verify-moyao-default-store-migration',
            OPS_SOURCE_SHA: sourceSha,
            OPS_EXPECTED_RUNTIME_SHA: runtimeSha,
        }).operation,
        'verify-moyao-default-store-migration',
    );
    assert.equal(
        operations.validateRequest({
            OPS_OPERATION: 'apply-moyao-default-store-migration-reviewed',
            OPS_SOURCE_SHA: sourceSha,
            OPS_EXPECTED_RUNTIME_SHA: runtimeSha,
            OPS_EXPECTED_PLAN_SHA256: 'c'.repeat(64),
        }).expectedPlanSha256,
        'c'.repeat(64),
    );
    assert.throws(() =>
        operations.validateRequest({
            OPS_OPERATION: 'apply-moyao-default-store-migration-reviewed',
            OPS_SOURCE_SHA: sourceSha,
            OPS_EXPECTED_RUNTIME_SHA: runtimeSha,
        }),
    );
});

void test('MOYAO migration logs only aggregate evidence and verifies after backup', () => {
    const runtimeSha = 'b'.repeat(40);
    const operationDigest = 'c'.repeat(64);
    const request = operations.validateRequest({
        OPS_OPERATION: 'apply-moyao-default-store-migration-reviewed',
        OPS_SOURCE_SHA: sourceSha,
        OPS_EXPECTED_RUNTIME_SHA: runtimeSha,
        OPS_EXPECTED_PLAN_SHA256: operationDigest,
    });
    const runtime = { markerSha: runtimeSha, currentRuntime: '/immutable/runtime' };
    const plan = {
        format: 1,
        schema: 'vendure-moyao-default-store-migration',
        mode: 'reviewed-default-to-dedicated-channel',
        sourceChannelCode: '__default_channel__',
        targetChannelCode: 'moyao-ai',
        contentBlockCount: 24,
        movedChannelRows: { storefront_promotion_page: 1 },
        addedRelations: { customer_channels_channel: 3 },
        removedDefaultRelations: { customer_channels_channel: 3 },
        crossStoreRelationConflicts: { customer_channels_channel: 0 },
        copiedChannelRows: { customer_store_entry: 2 },
        removedDefaultCustomerStoreEntries: 2,
        removedDefaultOrderMemberships: 7,
        profileWillChange: true,
        contentSettingsWillChange: false,
        sellerWillChange: true,
        sellerSeparationAction: 'SWAP_EXISTING_SELLERS',
        sellerIsolationConflictCount: 0,
        addedRequiredRoleAssignments: 2,
        orderSalesOwnerCount: 7,
        operationDigest,
    };
    const verification = {
        format: 1,
        schema: 'vendure-moyao-default-store-migration-verification',
        sourceChannelCode: '__default_channel__',
        targetChannelCode: 'moyao-ai',
        targetContentBlockCount: 24,
        relationTablesVerified: 11,
        copiedChannelTablesVerified: 1,
        movedChannelTablesVerified: 51,
        defaultOwnedOrderCount: 0,
        defaultOrderMembershipCount: 0,
        defaultRelationCount: 0,
        defaultCustomerStoreEntryCount: 0,
        profileMatches: true,
        contentSettingsMatch: true,
        sellerSeparated: true,
        targetRequiredRoleCount: 2,
    };
    let backupCount = 0;
    const result = operations.runMoyaoDefaultStoreMigration(request, {
        inspect: () => structuredClone(runtime),
        health: () => ({
            status: 'ok',
            output: 'Result=success\nExecMainStatus=0\nActiveState=inactive',
        }),
        backup: () => {
            backupCount++;
            return { file: '/safe/backup.sql.gz', invocationId: 'd'.repeat(32), offsite: true };
        },
        spawn: (_command, arguments_, options) => {
            assert.equal(options.env.STORE_ISOLATION_MODULE_ROOT, runtime.currentRuntime);
            const operation = arguments_.includes('verify')
                ? 'verify'
                : arguments_.at(-1) === operationDigest
                  ? 'apply'
                  : 'plan';
            const payload = operation === 'verify' ? verification : plan;
            return {
                status: 0,
                stdout:
                    `MOYAO_DEFAULT_STORE_${operation.toUpperCase()} ${JSON.stringify(payload)}\n` +
                    `MOYAO_DEFAULT_STORE_MIGRATION_OK operation=${operation}\n`,
                stderr: 'PRIVATE_ERROR_NOT_FORWARDED',
            };
        },
        script: '/fixed/migration.mjs',
    });
    assert.equal(backupCount, 1);
    assert.equal(result.applied, true);
    assert.equal(result.verification.targetContentBlockCount, 24);
});

void test('MOYAO migration plan reports Seller conflicts while reviewed apply blocks before backup', () => {
    const runtimeSha = 'b'.repeat(40);
    const operationDigest = 'c'.repeat(64);
    const plan = {
        format: 1,
        schema: 'vendure-moyao-default-store-migration',
        mode: 'reviewed-default-to-dedicated-channel',
        sourceChannelCode: '__default_channel__',
        targetChannelCode: 'moyao-ai',
        contentBlockCount: 1,
        movedChannelRows: { storefront_content_block: 1 },
        addedRelations: { product_channels_channel: 0 },
        removedDefaultRelations: { product_channels_channel: 1 },
        crossStoreRelationConflicts: { product_channels_channel: 0 },
        copiedChannelRows: { customer_store_entry: 0 },
        removedDefaultCustomerStoreEntries: 0,
        removedDefaultOrderMemberships: 0,
        profileWillChange: false,
        contentSettingsWillChange: false,
        sellerWillChange: true,
        sellerSeparationAction: 'SWAP_EXISTING_SELLERS',
        sellerIsolationConflictCount: 1,
        addedRequiredRoleAssignments: 0,
        orderSalesOwnerCount: 0,
        operationDigest,
    };
    const planOutput =
        `MOYAO_DEFAULT_STORE_PLAN ${JSON.stringify(plan)}\n` +
        'MOYAO_DEFAULT_STORE_MIGRATION_OK operation=plan\n';
    assert.deepEqual(operations.validateMoyaoDefaultStoreMigrationOutput(planOutput, 'plan'), plan);

    const request = operations.validateRequest({
        OPS_OPERATION: 'apply-moyao-default-store-migration-reviewed',
        OPS_SOURCE_SHA: sourceSha,
        OPS_EXPECTED_RUNTIME_SHA: runtimeSha,
        OPS_EXPECTED_PLAN_SHA256: operationDigest,
    });
    let backupCount = 0;
    assert.throws(
        () =>
            operations.runMoyaoDefaultStoreMigration(request, {
                inspect: () => ({ markerSha: runtimeSha, currentRuntime: '/immutable/runtime' }),
                health: () => ({
                    status: 'ok',
                    output: 'Result=success\nExecMainStatus=0\nActiveState=inactive',
                }),
                backup: () => {
                    backupCount++;
                    return {};
                },
                spawn: () => ({ status: 0, stdout: planOutput, stderr: '' }),
            }),
        /Seller is already used by another operating store/u,
    );
    assert.equal(backupCount, 0);
});

void test('order ownership operation logs only aggregate evidence and preserves the runtime', () => {
    const runtimeSha = 'b'.repeat(40);
    const operationDigest = 'c'.repeat(64);
    const request = operations.validateRequest({
        OPS_OPERATION: 'apply-order-sales-ownership-backfill-reviewed',
        OPS_SOURCE_SHA: sourceSha,
        OPS_EXPECTED_RUNTIME_SHA: runtimeSha,
        OPS_EXPECTED_PLAN_SHA256: operationDigest,
    });
    const runtime = { markerSha: runtimeSha, currentRuntime: '/immutable/runtime' };
    const aggregate = {
        format: 1,
        schema: 'vendure-order-sales-ownership-backfill',
        mode: 'deterministic-channel-membership',
        candidateCount: 10,
        countsByChannel: { __default_channel__: 7, 'moyao-ai': 3 },
        operationDigest,
    };
    let backupCount = 0;
    const result = operations.runOrderSalesOwnershipBackfill(request, {
        inspect: () => structuredClone(runtime),
        health: () => ({
            status: 'ok',
            output: 'Result=success\nExecMainStatus=0\nActiveState=inactive',
        }),
        backup: () => {
            backupCount++;
            return { file: '/safe/backup.sql.gz', invocationId: 'd'.repeat(32), offsite: true };
        },
        spawn: (_command, arguments_, options) => {
            const operation = arguments_.at(-1) === operationDigest ? 'apply' : 'plan';
            assert.equal(options.env.STORE_ISOLATION_MODULE_ROOT, runtime.currentRuntime);
            return {
                status: 0,
                stdout:
                    `ORDER_SALES_OWNERSHIP_${operation.toUpperCase()} ${JSON.stringify(aggregate)}\n` +
                    `ORDER_SALES_OWNERSHIP_BACKFILL_OK operation=${operation}\n`,
                stderr: 'PRIVATE_ERROR_NOT_FORWARDED',
            };
        },
        script: '/fixed/backfill.mjs',
    });
    assert.equal(backupCount, 1);
    assert.equal(result.applied, true);
    assert.equal(result.plan.candidateCount, 10);
});

void test('store isolation audit validates sanitized output and stable runtime evidence', () => {
    const runtimeSha = 'b'.repeat(40);
    const request = operations.validateRequest({
        OPS_OPERATION: 'audit-store-isolation-data',
        OPS_SOURCE_SHA: sourceSha,
        OPS_EXPECTED_RUNTIME_SHA: runtimeSha,
    });
    const plan = { markerSha: runtimeSha, currentRuntime: '/immutable/runtime', keepDirectories: [] };
    const payload = {
        format: 2,
        schema: 'vendure-store-autonomy-audit',
        mode: 'read-only-consistent-snapshot',
        verdict: 'NO_GO',
        coverageComplete: true,
        checks: [],
        structure: [],
        securityReadiness: {
            icloudImap: { status: 'COMPLETE', activeAccounts: 3, incompatibleEndpoints: 1 },
            administratorMfa: {
                status: 'DATA_MISSING',
                activeAdministrators: null,
                enrolledAdministrators: null,
            },
        },
    };
    const result = operations.runStoreIsolationAudit(request, {
        inspect: () => structuredClone(plan),
        health: () => ({
            status: 'ok',
            output: 'Result=success\nExecMainStatus=0\nActiveState=inactive',
        }),
        spawn: (_command, arguments_, options) => {
            if (arguments_.includes('plan')) {
                return {
                    status: 0,
                    stdout: `USDT_MIGRATION_PLAN ${JSON.stringify({
                        databaseVersion: '8.4.0',
                        pending: [],
                        schema: { activeColumn: true },
                    })}\nUSDT_RUNTIME_GUARD_OK operation=plan\n`,
                    stderr: '',
                };
            }
            assert.equal(options.env.STORE_ISOLATION_MODULE_ROOT, plan.currentRuntime);
            assert.match(options.env.STORE_ISOLATION_AUDIT_KEY, /^[a-f0-9]{64}$/u);
            assert.equal(options.env.STORE_ISOLATION_REQUIRE_EXPECTED_SCHEMA, '0');
            return { status: 0, stdout: JSON.stringify(payload), stderr: 'PRIVATE_ERROR_NOT_FORWARDED' };
        },
        auditScript: '/fixed/audit.mjs',
    });
    assert.equal(result.runtimeSha, runtimeSha);
    assert.equal(result.migrationState.pendingCount, 0);
    assert.equal(result.audit.verdict, 'NO_GO');
    assert.deepEqual(result.audit.securityReadiness, payload.securityReadiness);
    assert.throws(() => operations.validateMigrationAuditOutput('invalid'));
    assert.throws(() => operations.validateStoreAutonomyAuditPayload('{'));
    let pendingHealthChecks = 0;
    assert.throws(
        () =>
            operations.runStoreIsolationAudit(request, {
                inspect: () => structuredClone(plan),
                health: () => {
                    pendingHealthChecks++;
                    return {
                        status: 'ok',
                        output: 'Result=success\nExecMainStatus=0\nActiveState=inactive',
                    };
                },
                spawn: (_command, arguments_) => {
                    assert.ok(arguments_.includes('plan'));
                    return {
                        status: 0,
                        stdout: `USDT_MIGRATION_PLAN ${JSON.stringify({
                            databaseVersion: '8.4.0',
                            pending: ['PendingMigration1789300800000'],
                            schema: { activeColumn: true },
                        })}\nUSDT_RUNTIME_GUARD_OK operation=plan\n`,
                        stderr: '',
                    };
                },
            }),
        /pending migrations/u,
    );
    assert.equal(pendingHealthChecks, 2);
    assert.throws(() =>
        operations.validateStoreAutonomyAuditPayload(JSON.stringify({ ...payload, customerId: 123 })),
    );
    const unsafeReadiness = structuredClone(payload);
    unsafeReadiness.securityReadiness.icloudImap.incompatibleEndpoints = 4;
    assert.throws(
        () => operations.validateStoreAutonomyAuditPayload(JSON.stringify(unsafeReadiness)),
        /Invalid security readiness counts/u,
    );
    const nonAggregateReadiness = structuredClone(payload);
    nonAggregateReadiness.securityReadiness.icloudImap.host = 'private-host.example.test';
    assert.throws(() => operations.validateStoreAutonomyAuditPayload(JSON.stringify(nonAggregateReadiness)));
    assert.throws(
        () =>
            operations.runStoreIsolationAudit(request, {
                inspect: () => ({ ...plan, markerSha: 'c'.repeat(40) }),
                health: () => ({
                    status: 'ok',
                    output: 'Result=success\nExecMainStatus=0\nActiveState=inactive',
                }),
                spawn: () => assert.fail('must not run'),
            }),
        /runtime SHA/u,
    );
    assert.throws(
        () =>
            operations.runStoreIsolationAudit(request, {
                inspect: () => structuredClone(plan),
                health: () => ({
                    status: 'ok',
                    output: 'Result=failed\nExecMainStatus=1\nActiveState=failed',
                }),
                spawn: () => assert.fail('must not run'),
            }),
        /not successful/u,
    );
});

void test('administrator and product readiness audit reports blockers without exposing SKU labels', () => {
    const runtimeSha = 'b'.repeat(40);
    const request = operations.validateRequest({
        OPS_OPERATION: 'audit-administrator-product-readiness',
        OPS_SOURCE_SHA: sourceSha,
        OPS_EXPECTED_RUNTIME_SHA: runtimeSha,
        OPS_PRODUCT_ID: '1',
    });
    const plan = { markerSha: runtimeSha, currentRuntime: '/immutable/runtime' };
    const administrator = {
        mode: 'read-only',
        readyForStagedMigration: false,
        activeAdministratorCount: 3,
        ownerAdministratorIds: ['1'],
        existingProfileCount: 0,
        legacyPrimaries: [],
        unmapped: [{ administratorId: '3', roleCodes: ['Staff'], channelIds: [], channelCodes: [] }],
        blockers: [{ code: 'MANUAL_ACCOUNT_MAPPING_REQUIRED', count: 1 }],
    };
    const product = {
        mode: 'read-only',
        productId: '1',
        editableAsExclusiveStoreProduct: false,
        product: { id: '1', channels: [{ id: '1', code: '__default_channel__' }] },
        related: { variants: [{ id: '7', label: 'PRIVATE-SKU' }] },
        stockOwnership: {
            variantIds: ['7'],
            levels: [
                {
                    id: '11',
                    productVariantId: '7',
                    stockLocationId: '2',
                    stockOnHand: 100,
                    stockAllocated: -2,
                    stockLocationExists: true,
                    channels: [{ id: '1', code: '__default_channel__' }],
                    stockLocationName: 'PRIVATE-WAREHOUSE',
                    sku: 'PRIVATE-SKU',
                },
            ],
        },
        historicalSales: {
            orderCount: 2,
            orderLineCount: 3,
            bySalesChannel: [
                { channelId: '1', channelCode: '__default_channel__', orderCount: 2, orderLineCount: 3 },
            ],
        },
        blockers: [{ code: 'PRODUCT_WITHOUT_STORE', entityId: '1' }],
    };
    let healthChecks = 0;
    const result = operations.runAdministratorProductReadinessAudit(request, {
        inspect: () => structuredClone(plan),
        health: () => {
            healthChecks++;
            return { status: 'ok', output: 'Result=success\nExecMainStatus=0\nActiveState=inactive' };
        },
        spawn: (_command, arguments_, options) => {
            assert.equal(options.env.STORE_ISOLATION_MODULE_ROOT, plan.currentRuntime);
            assert.ok(arguments_[0].startsWith('--env-file='));
            return {
                status: 0,
                stdout: JSON.stringify(arguments_.includes('--product-id=1') ? product : administrator),
                stderr: 'PRIVATE_ERROR_NOT_FORWARDED',
            };
        },
        administratorScript: '/fixed/administrator-access-preflight.mjs',
        productScript: '/fixed/product-ownership-preflight.mjs',
    });
    assert.equal(healthChecks, 2);
    assert.equal(result.administrator.readyForStagedMigration, false);
    assert.equal(result.administrator.unmappedCount, 1);
    assert.equal(result.product.editableAsExclusiveStoreProduct, false);
    assert.equal(result.product.relatedCounts.variants, 1);
    assert.deepEqual(result.product.stockOwnership, {
        variantCount: 1,
        variantIds: ['7'],
        variantIdsTruncated: false,
        levelCount: 1,
        levels: [
            {
                id: '11',
                productVariantId: '7',
                stockLocationId: '2',
                stockOnHand: 100,
                stockAllocated: -2,
                stockLocationExists: true,
                channelCount: 1,
                channels: [{ id: '1', code: '__default_channel__' }],
                channelsTruncated: false,
            },
        ],
        levelsTruncated: false,
        detailsTruncated: false,
    });
    assert.deepEqual(result.product.historicalSales, {
        orderCount: 2,
        orderLineCount: 3,
        bySalesChannel: [{ channelCode: '__default_channel__', orderCount: 2, orderLineCount: 3 }],
    });
    assert.equal(result.product.blockerCount, 1);
    assert.ok(!JSON.stringify(result).includes('PRIVATE-SKU'));
    assert.ok(!JSON.stringify(result).includes('PRIVATE-WAREHOUSE'));
    assert.ok(!JSON.stringify(result).includes('PRIVATE_ERROR_NOT_FORWARDED'));
    assert.throws(() =>
        operations.runAdministratorProductReadinessAudit(request, {
            inspect: () => ({ ...plan, markerSha: 'c'.repeat(40) }),
            health: () => assert.fail('must not run'),
            spawn: () => assert.fail('must not run'),
        }),
    );
    assert.throws(
        () =>
            operations.runAdministratorProductReadinessAudit(request, {
                inspect: () => structuredClone(plan),
                health: () => ({
                    status: 'ok',
                    output: 'Result=success\nExecMainStatus=0\nActiveState=inactive',
                }),
                spawn: () => ({ status: 1, stdout: '', stderr: 'PRIVATE_ERROR_NOT_FORWARDED' }),
            }),
        /fixed read-only administrator audit failed/u,
    );
    assert.throws(
        () =>
            operations.runAdministratorProductReadinessAudit(request, {
                inspect: () => structuredClone(plan),
                health: () => ({
                    status: 'ok',
                    output: 'Result=success\nExecMainStatus=0\nActiveState=inactive',
                }),
                spawn: () => ({
                    status: 1,
                    stdout: '',
                    stderr: 'PRIVATE_ERROR_NOT_FORWARDED\nREAD_ONLY_AUDIT_FAILURE code=ER_BAD_FIELD_ERROR digest=0123456789ab\n',
                }),
            }),
        error => {
            assert.match(error.message, /code=ER_BAD_FIELD_ERROR digest=0123456789ab/u);
            assert.doesNotMatch(error.message, /PRIVATE_ERROR_NOT_FORWARDED/u);
            return true;
        },
    );
});

function stockReadinessAuditFixture() {
    const runtimeSha = 'b'.repeat(40);
    const request = operations.validateRequest({
        OPS_OPERATION: 'audit-administrator-product-readiness',
        OPS_SOURCE_SHA: sourceSha,
        OPS_EXPECTED_RUNTIME_SHA: runtimeSha,
        OPS_PRODUCT_ID: '1',
    });
    const plan = { markerSha: runtimeSha, currentRuntime: '/immutable/runtime' };
    const administrator = {
        mode: 'read-only',
        readyForStagedMigration: false,
        activeAdministratorCount: 1,
        ownerAdministratorIds: ['1'],
        existingProfileCount: 0,
        legacyPrimaries: [],
        unmapped: [],
        blockers: [],
    };
    const product = {
        mode: 'read-only',
        productId: '1',
        editableAsExclusiveStoreProduct: false,
        product: { channels: [{ id: '1', code: '__default_channel__' }] },
        related: { variants: [{ id: '7' }] },
        stockOwnership: {
            variantIds: ['7'],
            levels: [
                {
                    id: '11',
                    productVariantId: '7',
                    stockLocationId: '2',
                    stockOnHand: -4,
                    stockAllocated: -2,
                    stockLocationExists: false,
                    channels: [{ id: '1', code: null }],
                },
            ],
        },
        historicalSales: { orderCount: 0, orderLineCount: 0, bySalesChannel: [] },
        blockers: [{ code: 'PRODUCT_WITHOUT_STORE', entityId: '1' }],
    };
    let healthChecks = 0;
    const run = () =>
        operations.runAdministratorProductReadinessAudit(request, {
            inspect: () => structuredClone(plan),
            health: () => {
                healthChecks++;
                return { status: 'ok', output: 'Result=success\nExecMainStatus=0\nActiveState=inactive' };
            },
            spawn: (command, args) => {
                assert.equal(command, '/usr/bin/node');
                assert.ok(!args.includes('--apply'));
                return {
                    status: 0,
                    stdout: JSON.stringify(args.includes('--product-id=1') ? product : administrator),
                    stderr: 'PRIVATE-STOCK-CHILD-ERROR',
                };
            },
        });
    return { product, run, healthChecks: () => healthChecks };
}

void test('stock ownership evidence preserves negative integers, missing locations and empty inventory', () => {
    const auditFixture = stockReadinessAuditFixture();
    const result = auditFixture.run();
    assert.equal(result.product.editableAsExclusiveStoreProduct, false);
    assert.deepEqual(result.product.historicalSales, auditFixture.product.historicalSales);
    assert.equal(result.product.stockOwnership.levels[0].stockOnHand, -4);
    assert.equal(result.product.stockOwnership.levels[0].stockAllocated, -2);
    assert.equal(result.product.stockOwnership.levels[0].stockLocationExists, false);
    assert.deepEqual(result.product.stockOwnership.levels[0].channels, [{ id: '1', code: null }]);
    assert.equal(result.product.detailsTruncated, false);
    auditFixture.product.related.variants = [];
    auditFixture.product.stockOwnership = { variantIds: [], levels: [] };
    assert.deepEqual(auditFixture.run().product.stockOwnership, {
        variantCount: 0,
        variantIds: [],
        variantIdsTruncated: false,
        levelCount: 0,
        levels: [],
        levelsTruncated: false,
        detailsTruncated: false,
    });
});

void test('stock ownership audit rejects malformed or out-of-scope evidence and still checks health', async t => {
    const mutations = [
        ['missing stock evidence', product => delete product.stockOwnership],
        ['non-array variants', product => (product.stockOwnership.variantIds = {})],
        ['duplicate variants', product => product.stockOwnership.variantIds.push('7')],
        ['duplicate related variants', product => product.related.variants.push({ id: '7' })],
        ['missing related variant', product => (product.stockOwnership.variantIds = [])],
        ['unrelated variant', product => (product.stockOwnership.variantIds = ['8'])],
        ['numeric variant ID', product => (product.stockOwnership.variantIds = [7])],
        ['zero variant ID', product => (product.stockOwnership.variantIds = ['0'])],
        ['noncanonical variant ID', product => (product.stockOwnership.variantIds = ['07'])],
        ['private invalid ID', product => (product.stockOwnership.variantIds = ['PRIVATE-STOCK-INPUT'])],
        ['invalid related variant ID', product => (product.related.variants[0].id = null)],
        ['non-array levels', product => (product.stockOwnership.levels = {})],
        ['invalid level', product => (product.stockOwnership.levels = [null])],
        [
            'duplicate level ID',
            product => product.stockOwnership.levels.push(product.stockOwnership.levels[0]),
        ],
        ['invalid level ID', product => (product.stockOwnership.levels[0].id = '0')],
        ['unrelated level variant', product => (product.stockOwnership.levels[0].productVariantId = '8')],
        ['invalid location ID', product => (product.stockOwnership.levels[0].stockLocationId = '-2')],
        ['fractional stock', product => (product.stockOwnership.levels[0].stockOnHand = 0.5)],
        [
            'unsafe stock',
            product => (product.stockOwnership.levels[0].stockOnHand = Number.MAX_SAFE_INTEGER + 1),
        ],
        ['non-number allocated', product => (product.stockOwnership.levels[0].stockAllocated = '2')],
        ['fractional allocated', product => (product.stockOwnership.levels[0].stockAllocated = -0.5)],
        [
            'invalid location existence',
            product => (product.stockOwnership.levels[0].stockLocationExists = 'false'),
        ],
        ['non-array Channels', product => (product.stockOwnership.levels[0].channels = {})],
        ['invalid Channel', product => (product.stockOwnership.levels[0].channels = [null])],
        ['invalid Channel ID', product => (product.stockOwnership.levels[0].channels[0].id = 1)],
        [
            'invalid Channel code',
            product =>
                (product.stockOwnership.levels[0].channels[0].code = { secret: 'PRIVATE-STOCK-INPUT' }),
        ],
        [
            'duplicate Channel IDs',
            product => product.stockOwnership.levels[0].channels.push({ id: '1', code: null }),
        ],
    ];
    for (const [label, mutate] of mutations) {
        await t.test(label, () => {
            const auditFixture = stockReadinessAuditFixture();
            mutate(auditFixture.product);
            assert.throws(auditFixture.run, error => {
                assert.doesNotMatch(error.message, /PRIVATE-STOCK/u);
                return true;
            });
            assert.equal(auditFixture.healthChecks(), 2);
        });
    }
});

void test('stock ownership output caps every detail array while retaining totals and stripping private fields', () => {
    const auditFixture = stockReadinessAuditFixture();
    auditFixture.product.editableAsExclusiveStoreProduct = true;
    const privateValue = 'PRIVATE-STOCK-INPUT';
    const variantIds = Array.from({ length: 51 }, (_, index) => String(index + 1));
    auditFixture.product.related.variants = variantIds.map(id => ({ id, label: privateValue }));
    auditFixture.product.stockOwnership = {
        variantIds,
        warehouseName: privateValue,
        customer: { email: privateValue },
        secret: privateValue,
        levels: variantIds.map((id, index) => ({
            id: String(index + 100),
            productVariantId: id,
            stockLocationId: '2',
            stockOnHand: 100,
            stockAllocated: 0,
            stockLocationExists: true,
            warehouseName: privateValue,
            sku: privateValue,
            customer: { email: privateValue },
            token: privateValue,
            channels: Array.from({ length: 11 }, (_, channelIndex) => ({
                id: String(channelIndex + 1),
                code: channelIndex === 0 ? null : `store-${channelIndex}`,
                name: privateValue,
                token: privateValue,
            })),
        })),
    };
    const result = auditFixture.run();
    const stock = result.product.stockOwnership;
    assert.equal(stock.variantCount, 51);
    assert.equal(stock.variantIds.length, 50);
    assert.equal(stock.variantIdsTruncated, true);
    assert.equal(stock.levelCount, 51);
    assert.equal(stock.levels.length, 50);
    assert.equal(stock.levelsTruncated, true);
    assert.equal(stock.detailsTruncated, true);
    assert.equal(result.product.detailsTruncated, true);
    assert.equal(result.product.editableAsExclusiveStoreProduct, true);
    assert.equal(result.product.relatedCounts.variants, 51);
    for (const level of stock.levels) {
        assert.equal(level.channelCount, 11);
        assert.equal(level.channels.length, 10);
        assert.equal(level.channelsTruncated, true);
    }
    assert.doesNotMatch(
        JSON.stringify(result),
        /PRIVATE-STOCK|warehouseName|customer|"sku"|"token"|"secret"/u,
    );
    auditFixture.product.related.variants = [{ id: '1' }];
    auditFixture.product.stockOwnership.variantIds = ['1'];
    auditFixture.product.stockOwnership.levels = [auditFixture.product.stockOwnership.levels[0]];
    const channelOnly = auditFixture.run().product;
    assert.equal(channelOnly.stockOwnership.variantIdsTruncated, false);
    assert.equal(channelOnly.stockOwnership.levelsTruncated, false);
    assert.equal(channelOnly.stockOwnership.detailsTruncated, true);
    assert.equal(channelOnly.detailsTruncated, true);
    assert.equal(channelOnly.stockOwnership.levels[0].channelCount, 11);
    auditFixture.product.stockOwnership.levels[0].channels.pop();
    assert.equal(auditFixture.run().product.stockOwnership.detailsTruncated, false);
});

void test('stock ownership validates omitted rows and Channels before truncating evidence', () => {
    for (const invalidTail of ['level', 'Channel']) {
        const auditFixture = stockReadinessAuditFixture();
        const level = auditFixture.product.stockOwnership.levels[0];
        if (invalidTail === 'level') {
            auditFixture.product.stockOwnership.levels = Array.from({ length: 51 }, (_, index) => ({
                ...level,
                id: String(index + 100),
            }));
            auditFixture.product.stockOwnership.levels[50].productVariantId = '8';
        } else {
            level.channels = Array.from({ length: 11 }, (_, index) => ({
                id: String(index + 1),
                code: null,
            }));
            level.channels[10].code = { token: 'PRIVATE-STOCK-INPUT' };
        }
        assert.throws(auditFixture.run, error => {
            assert.doesNotMatch(error.message, /PRIVATE-STOCK/u);
            return true;
        });
        assert.equal(auditFixture.healthChecks(), 2);
    }
});

void test('reviewed retention preserves current, two rollback releases, backup and unrelated files', t => {
    const f = fixture(t);
    const backup = path.join(f.releasesDir, 'vendure-backup.sql.gz');
    const checksum = path.join(f.releasesDir, `${f.releases[0]}.tar.gz.sha256`);
    writeFileSync(backup, 'fixture backup');
    writeFileSync(checksum, 'fixture checksum');
    operations.retainReviewedPlan(f.request, f.inspect);
    for (const index of [1, 2, 3]) {
        assert.ok(existsSync(path.join(f.releasesDir, f.releases[index])));
        assert.ok(existsSync(path.join(f.releasesDir, `${f.releases[index]}.tar.gz`)));
    }
    for (const index of [0, 4]) assert.equal(existsSync(path.join(f.releasesDir, f.releases[index])), false);
    assert.ok(existsSync(backup));
    assert.ok(existsSync(checksum));
});

void test('a stale candidate inventory or operations revision cannot reuse a reviewed plan', t => {
    const f = fixture(t);
    assert.throws(
        () => operations.retainReviewedPlan({ ...f.request, sourceSha: 'b'.repeat(40) }, f.inspect),
        /plan changed/u,
    );
    mkdirSync(path.join(f.releasesDir, `${'6'.repeat(40)}-600-1-linux-x64`));
    assert.throws(() => operations.retainReviewedPlan(f.request, f.inspect), /plan changed/u);
    assert.ok(existsSync(path.join(f.releasesDir, f.releases[0])));
});

void test('an inventory change between validation and apply prevents every deletion', t => {
    const f = fixture(t);
    let reads = 0;
    const inspect = () => {
        if (++reads === 2) mkdirSync(path.join(f.releasesDir, `${'6'.repeat(40)}-600-1-linux-x64`));
        return f.inspect();
    };
    assert.throws(() => operations.retainReviewedPlan(f.request, inspect), /Release state changed/u);
    assert.ok(existsSync(path.join(f.releasesDir, f.releases[0])));
});

void test('a symlink substituted for a reviewed directory cannot delete its destination', t => {
    const f = fixture(t);
    const outside = path.join(f.root, 'outside');
    mkdirSync(outside);
    writeFileSync(path.join(outside, 'keep'), 'fixture');
    const target = path.join(f.releasesDir, f.releases[0]);
    const apply = plan => {
        rmSync(target, { recursive: true });
        symlinkSync(outside, target);
        retention.applyRetentionPlan(plan);
    };
    assert.throws(() => operations.retainReviewedPlan(f.request, f.inspect, apply), /symbolic link/u);
    assert.ok(existsSync(path.join(outside, 'keep')));
    assert.ok(existsSync(path.join(f.releasesDir, f.releases[4])));
});

void test('platform governance data preflight is pinned, read-only, and verifies runtime and health after failures', () => {
    const runtimeSha = 'b'.repeat(40);
    const request = operations.validateRequest({
        OPS_OPERATION: 'plan-platform-store-governance',
        OPS_SOURCE_SHA: sourceSha,
        OPS_EXPECTED_RUNTIME_SHA: runtimeSha,
    });
    const runtime = { markerSha: runtimeSha, currentRuntime: '/immutable/runtime' };
    const audit = {
        schema: 'vendure-platform-governance-production-preflight-v1',
        mode: 'READ_ONLY',
        productionApply: false,
        snapshotHash: 'a'.repeat(64),
        resourceCount: 10,
        unresolvedResourceCount: 2,
        paymentMethodCount: 1,
        enabledStoreSwitchCount: 0,
        compressedPlan: 'YWJj',
    };
    let checkedHealth = 0;
    const dependencies = {
        inspect: () => structuredClone(runtime),
        health: () => {
            checkedHealth++;
            return { status: 'ok', output: 'Result=success\nExecMainStatus=0\nActiveState=inactive' };
        },
        spawn: (_command, args, options) => {
            assert.deepEqual(args, [
                '--env-file=/var/www/kaiyuangouwu/packages/dev-server/.env',
                '/fixed/preflight.mjs',
            ]);
            assert.equal(options.env.STORE_ISOLATION_MODULE_ROOT, runtime.currentRuntime);
            return { status: 0, stdout: JSON.stringify(audit), stderr: 'PRIVATE_ERROR' };
        },
        script: '/fixed/preflight.mjs',
        persistPlan: compressed => ({ sha256: createHash('sha256').update(compressed).digest('hex') }),
    };
    assert.equal(
        operations.runPlatformGovernanceDataPreflight(request, dependencies).audit.snapshotHash,
        audit.snapshotHash,
    );
    assert.equal(checkedHealth, 2);
    assert.throws(
        () => operations.validateRequest({ OPS_OPERATION: request.operation, OPS_SOURCE_SHA: sourceSha }),
        /runtime SHA/u,
    );
    assert.throws(
        () =>
            operations.runPlatformGovernanceDataPreflight(request, {
                ...dependencies,
                spawn: () => ({
                    status: 1,
                    stdout: '',
                    stderr: 'PRIVATE_ERROR\nREAD_ONLY_AUDIT_FAILURE code=ER_BAD_FIELD_ERROR digest=0123456789ab\n',
                }),
            }),
        error => {
            assert.ok(error.message.includes('ER_BAD_FIELD_ERROR'));
            assert.ok(!error.message.includes('PRIVATE_ERROR'));
            return true;
        },
    );
    assert.equal(checkedHealth, 4);
    assert.throws(() =>
        operations.runPlatformGovernanceDataPreflight(request, {
            ...dependencies,
            spawn: () => ({
                status: 0,
                stdout: JSON.stringify({ ...audit, productionApply: true }),
                stderr: '',
            }),
        }),
    );
    assert.equal(checkedHealth, 6);
});

void test('the workflow shell accepts the fixed read-only governance operation and rejects unknown operations', () => {
    const workflow = readFileSync(
        path.join(repositoryRoot, '.github/workflows/production_operations.yml'),
        'utf8',
    );
    const validation = workflow.match(/case "\$OPS_OPERATION" in[\s\S]*?\besac/u)?.[0];
    assert.ok(validation, 'Actual workflow shell allow-list required');
    const invoke = (operation, plan = '') =>
        spawnSync('bash', ['-c', validation], {
            env: { OPS_OPERATION: operation, OPS_EXPECTED_PLAN_SHA256: plan },
            encoding: 'utf8',
        });
    assert.equal(invoke('plan-platform-store-governance').status, 0);
    assert.equal(invoke('unknown-operation').status, 1);
    assert.equal(invoke('plan-platform-store-governance', 'a'.repeat(64)).status, 1);
});

void test('notification operation guards preserve settings, deduplicate delivery and encrypt credential transfer', () => {
    const result = spawnSync(
        process.execPath,
        [
            '--test',
            'deploy/notification-configuration-guard.spec.mjs',
            'deploy/monitor-notifications.spec.mjs',
        ],
        { cwd: repositoryRoot, encoding: 'utf8' },
    );
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const workflow = readFileSync(
        path.join(repositoryRoot, '.github/workflows/production_operations.yml'),
        'utf8',
    );
    assert.match(workflow, /prepare-notification-secret-transfer/u);
    assert.match(workflow, /OPS_NOTIFICATION_PUBLIC_KEY=\{notification_public_key\}/u);
});

void test('retired custom Dashboard UI sources stay absent from the managed release tree', () => {
    for (const name of ['catalog-management-plugin', 'icloud-relay-plugin', 'operations-dashboard-plugin']) {
        assert.equal(existsSync(path.join(repositoryRoot, 'packages', name, 'src/dashboard')), false);
        assert.ok(existsSync(path.join(repositoryRoot, 'packages', name, 'src/index.ts')));
    }
});

function nodeCoreFixture(t, count = 3) {
    const parent = path.join(repositoryRoot, 'artifacts', 'node-core-retention-tests');
    mkdirSync(parent, { recursive: true });
    const root = mkdtempSync(path.join(parent, 'fixture-'));
    t.after(() => rmSync(root, { recursive: true, force: false }));
    const directory = path.join(root, 'cores');
    const procRoot = path.join(root, 'proc');
    mkdirSync(directory, { mode: 0o755 });
    mkdirSync(procRoot);
    const files = Array.from({ length: count }, (_, index) => {
        const pid = 910001 + index;
        const name = `core._usr_bin_node.1000.7cd4e271-7224-40ac-8b46-3dfba399d1a3.${pid}.12345`;
        const file = path.join(directory, name);
        writeFileSync(file, 'synthetic fixture; never read by the retention helper');
        utimesSync(file, 1_700_000_000 + index, 1_700_000_000 + index);
        return { file, pid, allocatedBytes: Number(statSync(file, { bigint: true }).blocks * 512n) };
    });
    const options = {
        directory,
        procRoot,
        directoryUid: statSync(directory).uid,
        fileUid: statSync(files[0]?.file ?? directory).uid,
        byteBudget: files[0]?.allocatedBytes ?? 4096,
    };
    return { root, directory, procRoot, files, options };
}

void test('Node core retention defaults to dry-run and reclaims only oldest completed dumps above its budget', t => {
    const coreSetup = nodeCoreFixture(t);
    const { files, options } = coreSetup;
    const dry = nodeCoreRetention.run({ arguments_: [], options });
    assert.equal(dry.mode, 'dry-run');
    assert.equal(dry.removedFiles.length, 0);
    assert.deepEqual(
        dry.deleteFiles.map(item => item.file),
        files.slice(0, 2).map(item => item.file),
    );
    assert.ok(files.every(item => existsSync(item.file)));
    const result = nodeCoreRetention.run({ arguments_: ['--apply'], options });
    assert.equal(result.removedFiles.length, 2);
    assert.equal(existsSync(files[2].file), true);
    assert.equal(result.latestCompleted, files[2].file);
    assert.equal(nodeCoreRetention.run({ arguments_: ['--apply'], options }).removedFiles.length, 0);
    assert.throws(() => nodeCoreRetention.run({ arguments_: ['--root', coreSetup.root], options }));
    assert.throws(() => nodeCoreRetention.run({ arguments_: ['--apply', '--dry-run'], options }));
});

void test('Node core retention preserves the newest oversized diagnostic and every file below budget', t => {
    const { files, options } = nodeCoreFixture(t);
    const generous = nodeCoreRetention.run({ options: { ...options, byteBudget: 10 * options.byteBudget } });
    assert.equal(generous.deleteFiles.length, 0);
    const small = nodeCoreRetention.run({
        arguments_: ['--apply'],
        options: { ...options, byteBudget: options.byteBudget - 1 },
    });
    assert.equal(small.status, 'protected-over-budget');
    assert.equal(small.latestCompleted, files[2].file);
    assert.equal(existsSync(files[2].file), true);
    assert.equal(nodeCoreRetention.BYTE_BUDGET, 2 * 1024 ** 3);
});

void test('Node core retention protects active PIDs, open descriptors and unrecognized entries', t => {
    const { directory, files, procRoot, options } = nodeCoreFixture(t);
    mkdirSync(path.join(procRoot, String(files[0].pid), 'fd'), { recursive: true });
    mkdirSync(path.join(procRoot, '910099', 'fd'), { recursive: true });
    symlinkSync(files[1].file, path.join(procRoot, '910099', 'fd', '7'));
    const unknown = path.join(directory, 'customer-file-do-not-touch');
    writeFileSync(unknown, 'fixture');
    const linked = path.join(
        directory,
        'core._usr_bin_node.1000.7cd4e271-7224-40ac-8b46-3dfba399d1a3.910088.12345',
    );
    symlinkSync(files[2].file, linked);
    const result = nodeCoreRetention.run({ arguments_: ['--apply'], options });
    assert.equal(result.removedFiles.length, 0);
    assert.equal(result.status, 'protected-over-budget');
    assert.deepEqual(
        new Set(result.protectedFiles.map(item => item.reason)),
        new Set(['active-pid', 'open-descriptor', 'unknown-name', 'unmanaged-file']),
    );
    assert.ok(files.every(item => existsSync(item.file)));
    assert.equal(existsSync(unknown), true);
});

void test('an empty newer Node core never replaces the latest complete oversized diagnostic', t => {
    const { directory, files, options } = nodeCoreFixture(t, 2);
    const empty = path.join(
        directory,
        'core._usr_bin_node.1000.7cd4e271-7224-40ac-8b46-3dfba399d1a3.910088.12345',
    );
    writeFileSync(empty, '');
    utimesSync(empty, 1_700_000_100, 1_700_000_100);
    const result = nodeCoreRetention.run({ arguments_: ['--apply'], options: { ...options, byteBudget: 1 } });
    assert.equal(result.latestCompleted, files[1].file);
    assert.equal(result.status, 'protected-over-budget');
    assert.equal(existsSync(files[1].file), true);
    assert.equal(existsSync(empty), true);
    assert.ok(result.protectedFiles.some(item => item.file === empty && item.reason === 'incomplete-file'));
});

void test('Node core retention rejects foreign ownership, hard links and redirected directories', t => {
    const { root, directory, files, options } = nodeCoreFixture(t);
    const wrongOwner = nodeCoreRetention.inspect({ ...options, fileUid: options.fileUid + 1 });
    assert.equal(wrongOwner.deleteFiles.length, 0);
    assert.ok(wrongOwner.protectedFiles.every(item => item.reason === 'unmanaged-file'));
    linkSync(files[0].file, path.join(root, 'external-reference'));
    const linked = nodeCoreRetention.inspect(options);
    assert.ok(
        linked.protectedFiles.some(item => item.file === files[0].file && item.reason === 'unmanaged-file'),
    );
    const redirect = path.join(root, 'redirect');
    symlinkSync(directory, redirect);
    assert.throws(() => nodeCoreRetention.inspect({ ...options, directory: redirect }), /real directory/u);
    chmodSync(directory, 0o777);
    assert.throws(() => nodeCoreRetention.inspect(options), /writable by another account/u);
});

void test('Node core retention fails closed when process references cannot be verified, without reading dumps', t => {
    const { files, options } = nodeCoreFixture(t);
    const denied = Object.assign(new Error('unavailable fixture metadata'), { code: 'EACCES' });
    const io = {
        ...require('node:fs'),
        readFileSync: () => assert.fail('Dump contents must never be read'),
        readdirSync: file => {
            if (file === options.procRoot) throw denied;
            return require('node:fs').readdirSync(file);
        },
    };
    assert.throws(
        () => nodeCoreRetention.run({ arguments_: ['--apply'], options: { ...options, io } }),
        denied,
    );
    assert.ok(files.every(item => existsSync(item.file)));
    assert.equal(
        nodeCoreRetention.run({
            options: { ...options, io: { ...require('node:fs'), readFileSync: io.readFileSync } },
        }).mode,
        'dry-run',
    );
});

void test('Node core retention rejects a changed inventory and rechecks each unlink after the previous deletion', t => {
    const { files, options } = nodeCoreFixture(t);
    const plan = nodeCoreRetention.inspect(options);
    writeFileSync(files[0].file, 'changed metadata');
    assert.throws(() => nodeCoreRetention.apply(plan, options), /inventory changed/u);
    assert.ok(files.every(item => existsSync(item.file)));
    const current = nodeCoreRetention.inspect(options);
    const changedCandidate = current.deleteFiles[1].file;
    assert.throws(
        () =>
            nodeCoreRetention.apply(current, {
                ...options,
                onRemoved: () => writeFileSync(changedCandidate, 'changed after the first unlink'),
            }),
        /metadata changed/u,
    );
    assert.equal(existsSync(changedCandidate), true);
    assert.equal(existsSync(current.latestCompleted), true);
});

void test('Node core maintenance installs only its fixed helper and hardened timer without bypassing release guards', () => {
    const script = readFileSync(path.join(repositoryRoot, 'deploy/deploy-production-from-s3.sh'), 'utf8');
    const service = readFileSync(
        path.join(repositoryRoot, 'deploy/systemd/vendure-node-core-retention.service'),
        'utf8',
    );
    const timer = readFileSync(
        path.join(repositoryRoot, 'deploy/systemd/vendure-node-core-retention.timer'),
        'utf8',
    );
    assert.match(script, /deploy\/systemd\/vendure-node-core-retention[.]cjs/u);
    assert.match(script, /systemctl enable --now vendure-node-core-retention[.]timer/u);
    assert.ok(
        script.indexOf('check_production_disk_staging_headroom\n') <
            script.indexOf('vendure-node-core-retention.cjs'),
    );
    assert.match(
        service,
        /^ExecStart=\/usr\/bin\/node \/usr\/local\/sbin\/vendure-node-core-retention --apply$/mu,
    );
    assert.match(service, /^ReadWritePaths=\/var\/lib\/apport\/coredump$/mu);
    for (const setting of [
        'NoNewPrivileges',
        'ProtectKernelTunables',
        'ProtectKernelModules',
        'ProtectControlGroups',
    ]) {
        assert.match(service, new RegExp(`^${setting}=true$`, 'mu'));
    }
    assert.match(service, /^ProtectSystem=strict$/mu);
    assert.match(timer, /^OnBootSec=5m$/mu);
    assert.match(timer, /^OnUnitActiveSec=15m$/mu);
    assert.equal(nodeCoreRetention.CORE_DIRECTORY, '/var/lib/apport/coredump');
});

void test('public document failures use the fixed API stdout and copy only bounded diagnostic categories', t => {
    const reads = [];
    const inspected = orderErrorSummary.inspectPublicDocumentRequests(
        () => ({ status: 'missing' }),
        file => {
            reads.push(file);
            return { status: 'missing' };
        },
    );
    assert.deepEqual(reads, ['/home/ubuntu/.pm2/logs/vendure-api-out.log']);
    assert.deepEqual(inspected.apiPublicDocuments, { status: 'missing' });
    const f = errorLogFixture(t);
    const row = {
        event: 'storefront.public-document.unavailable',
        stage: 'render-html',
        reason: 'public-html-render-failed',
        renderStage: 'renderer-load',
        errorName: 'Error',
        errorCode: 'MODULE_NOT_FOUND',
        durationMs: 123.6,
        frames: ['.server/public-page-renderer.cjs:1:24', '/secret/PRIVATE-PATH'],
        requestId: 'PRIVATE-ID',
        cfRay: 'PRIVATE-RAY',
        channelId: 'PRIVATE',
        message: 'token=PRIVATE customer@PRIVATE',
        host: 'PRIVATE-HOST',
    };
    writeFileSync(f.file, Array.from({ length: 5 }, () => '[error] ' + JSON.stringify(row)).join('\n'));
    const result = orderErrorSummary.summarizePublicDocumentFailures(f.file);
    assert.equal(result.matchingFailures, 5);
    assert.equal(result.latest.length, 3);
    assert.deepEqual(result.latest[0], {
        stage: 'render-html',
        reason: 'public-html-render-failed',
        renderStage: 'renderer-load',
        errorName: 'Error',
        errorCode: 'MODULE_NOT_FOUND',
        durationMs: 124,
        frames: ['.server/public-page-renderer.cjs:1:24'],
    });
    assert.doesNotMatch(JSON.stringify(result), /PRIVATE|token=|customer@/u);
    writeFileSync(
        f.file,
        JSON.stringify({
            ...row,
            stage: 'PRIVATE',
            reason: 'PRIVATE',
            renderStage: 'PRIVATE',
            errorName: 'PRIVATE',
            errorCode: 'PRIVATE',
            durationMs: 'PRIVATE',
            frames: ['PRIVATE'],
        }),
    );
    const unknown = orderErrorSummary.summarizePublicDocumentFailures(f.file);
    assert.equal(unknown.matchingFailures, 1);
    assert.deepEqual(unknown.latest, [{ frames: [] }]);
    assert.doesNotMatch(JSON.stringify(unknown), /PRIVATE/u);
    const link = path.join(f.root, 'public-link.log');
    symlinkSync(f.file, link);
    assert.deepEqual(orderErrorSummary.summarizePublicDocumentFailures(link), { status: 'symlink-refused' });
});

void test('preflight waits only for a running signature update and keeps real image failures blocking', () => {
    for (const scenario of ['update', 'unhealthy', 'stuck', 'healthy']) {
        let elapsed = 0;
        let probes = 0;
        const inspect = () => ({ ready: scenario === 'healthy' || (scenario === 'update' && probes >= 3) });
        const result = operations.waitForImageUpdate({
            inspect,
            readUpdate: () => ({
                status: 'ok',
                output: scenario === 'unhealthy' ? 'inactive' : 'activating',
            }),
            now: () => elapsed,
            sleep: () => {
                elapsed += 60_000;
                probes++;
            },
        });
        assert.equal(result.ready, ['healthy', 'update'].includes(scenario), scenario);
        if (scenario === 'unhealthy' || scenario === 'healthy') assert.equal(probes, 0);
        assert.ok(elapsed <= 180_000);
    }
    const source = readFileSync(path.join(repositoryRoot, 'deploy/production-operations.cjs'), 'utf8');
    assert.match(source, /const imageServices = waitForImageUpdate\(\)/u);
});

void test('runtime dependency probes have an independent heap, deadline and output budget', () => {
    const result = { status: 'PASS', packages: { express: '5.2.1', qs: '6.16.1', '@tiptap/core': '3.30.4' } };
    const actual = operations.boundedRuntimeSecurityVerification(
        '/reviewed-runtime',
        (binary, args, options) => {
            assert.equal(binary, process.execPath);
            assert.equal(args[0], '--max-old-space-size=256');
            assert.equal(path.basename(args[1]), 'verify-runtime-security-dependencies.cjs');
            assert.equal(args[2], '/reviewed-runtime');
            assert.equal(options.timeout, 60000);
            assert.equal(options.killSignal, 'SIGKILL');
            assert.equal(options.maxBuffer, 16384);
            return { status: 0, stdout: JSON.stringify(result) };
        },
    );
    assert.deepEqual(actual, result);
});

void test('probe timeouts and malformed output fail without forwarding dependency stderr or payloads', () => {
    const secret = 'private-probe-output-must-not-escape';
    for (const response of [
        { status: null, error: new Error(secret), stderr: secret },
        { status: 1, stderr: secret },
        { status: 0, stdout: secret },
        { status: 0, stdout: JSON.stringify({ status: 'PASS', packages: { injected: secret } }) },
    ]) {
        assert.throws(
            () => operations.boundedRuntimeSecurityVerification('/reviewed-runtime', () => response),
            error => {
                assert.equal(error.message.includes(secret), false);
                assert.match(
                    error.message,
                    /^Runtime security probe (?:failed or exceeded its resource budget|returned invalid evidence)$/u,
                );
                return true;
            },
        );
    }
});
