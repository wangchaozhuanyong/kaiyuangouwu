const path = require('node:path');

const runtimeDirectory = process.env.VENDURE_RUNTIME_DIR;

if (
    !runtimeDirectory ||
    !path.isAbsolute(runtimeDirectory) ||
    runtimeDirectory === path.parse(runtimeDirectory).root
) {
    throw new Error('VENDURE_RUNTIME_DIR must be an absolute candidate runtime directory');
}

const sharedEnvironment = {
    NODE_ENV: 'production',
    // Keep the business-time guard deterministic regardless of the PM2 daemon environment.
    TZ: 'Asia/Shanghai',
    RUN_JOB_QUEUE: '0',
    RUN_MIGRATIONS: 'false',
    // Public, non-secret routing invariants for the MOYAO AI multi-store ingress.
    // Keeping these in the PM2 definition prevents an omitted encrypted env value
    // from silently falling back to the local development hostname.
    STORE_DOMAIN_CNAME_TARGET: 'stores.moyaoai.com',
    STORE_DOMAIN_ROUTING_MODE: 'require-domain',
    STORE_DOMAIN_BYPASS_HOSTS: '',
    // Eligibility also requires this domain to be an active binding for the current channel.
    STOREFRONT_MDAC_ALLOWED_DOMAIN: process.env.STOREFRONT_MDAC_ALLOWED_DOMAIN ?? 'damatong.net',
    // Arrival card submission is customer-initiated: every job starts from a traveller
    // pressing submit in the storefront. The worker is therefore on unless a release
    // explicitly opts out; DRY_RUN stays opt-in so a dry run never becomes the default.
    STOREFRONT_MDAC_SUBMIT_ENABLED: process.env.STOREFRONT_MDAC_SUBMIT_ENABLED === 'false' ? 'false' : 'true',
    STOREFRONT_MDAC_SUBMIT_DRIVER: process.env.STOREFRONT_MDAC_SUBMIT_DRIVER ?? 'http',
    STOREFRONT_MDAC_SUBMIT_DRY_RUN: process.env.STOREFRONT_MDAC_SUBMIT_DRY_RUN === 'true' ? 'true' : 'false',
    STOREFRONT_MDAC_SUBMIT_DIR: process.env.STOREFRONT_MDAC_SUBMIT_DIR ?? '/var/lib/damatong/mdac-submissions',
    STOREFRONT_MDAC_SUBMIT_INTERVAL_MS: process.env.STOREFRONT_MDAC_SUBMIT_INTERVAL_MS ?? '20000',
    STORE_DOMAIN_AUTOMATION_MODE: process.env.STORE_DOMAIN_AUTOMATION_MODE ?? 'manual',
    CLOUDFLARE_SAAS_API_TOKEN: process.env.CLOUDFLARE_SAAS_API_TOKEN,
    CLOUDFLARE_SAAS_ZONE_ID: process.env.CLOUDFLARE_SAAS_ZONE_ID,
    CLOUDFLARE_SAAS_FALLBACK_ORIGIN: process.env.CLOUDFLARE_SAAS_FALLBACK_ORIGIN,
    CLOUDFLARE_SAAS_AUTO_MANAGE_DNS: process.env.CLOUDFLARE_SAAS_AUTO_MANAGE_DNS ?? 'false',
    // The promotion page remains available at /promo, but the main storefront is always direct.
    STOREFRONT_PROMOTION_GATE_ENABLED: 'false',
    // Explicit opt-in shared by API and Worker, including when PM2 retains an older daemon environment.
    CONTROLLED_TEST_PAYMENTS_ENABLED:
        process.env.CONTROLLED_TEST_PAYMENTS_ENABLED === 'true' ? 'true' : 'false',
    // Vendure's telemetry fallback writes .vendure/.installation-id below cwd,
    // which would mutate the verified immutable runtime directory.
    VENDURE_DISABLE_TELEMETRY: 'true',
    // Managed production releases activate a newly validated prompt Skill by default.
    // Operators can still disable this explicitly in the encrypted production .env.
    IMAGE_PROMPT_SKILL_AUTO_ACTIVATE: process.env.IMAGE_PROMPT_SKILL_AUTO_ACTIVATE ?? 'true',
};

const sharedProcessOptions = {
    // Collect the JS heap in both long-lived processes before the RSS restart guard.
    // Retain headroom for young-generation memory, image buffers and native allocations.
    node_args: ['--max-old-space-size=384', '--max-semi-space-size=16'],
    max_memory_restart: '768M',
    restart_delay: 5000,
};

module.exports = {
    apps: [
        {
            name: 'vendure-worker',
            cwd: runtimeDirectory,
            script: 'packages/dev-server/dist/index-worker.js',
            interpreter: process.execPath,
            env: sharedEnvironment,
            ...sharedProcessOptions,
        },
        {
            name: 'vendure-api',
            cwd: runtimeDirectory,
            script: 'packages/dev-server/dist/index.js',
            interpreter: process.execPath,
            env: sharedEnvironment,
            ...sharedProcessOptions,
        },
    ],
};
