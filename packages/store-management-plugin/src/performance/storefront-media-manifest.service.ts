import { Injectable } from '@nestjs/common';
import {
    Collection,
    LanguageCode,
    Product,
    ProductVariant,
    RequestContext,
    TransactionalConnection,
} from '@vendure/core';
import {
    StorefrontContentBlock,
    StorefrontContentService,
    type StorefrontImageKind,
} from '@vendure/storefront-content-plugin';
import { In } from 'typeorm';

import { ReferralPosterTemplate } from '../entities/referral-poster-template.entity';
import { ReferralProgramConfig } from '../entities/referral-program-config.entity';
import { StoreProfile } from '../entities/store-profile.entity';
import { promotionAssetPaths } from '../promotion/promotion-public-assets';
import { StorefrontPromotionService } from '../promotion/storefront-promotion.service';
import { referralPosterContentCode, referralPosterPresets } from '../referral/referral-poster-presets';

import { StorefrontPublicCacheService } from './storefront-public-cache.service';
import { PUBLIC_MEDIA_USES, publicContentImageKinds, publicHeroMobileImage } from './storefront-public-media';

export const STOREFRONT_MEDIA_MANIFEST_TTL_MS = 180_000;
const MAX_CATALOG_ROWS = 20_000;
interface CatalogAssetRow {
    featuredPreview?: string;
    featuredSource?: string;
    preview?: string;
    source?: string;
}

export interface StorefrontMediaManifest {
    channelId: string;
    host: string;
    paths: string[];
    uses: Array<{ path: string; kind: StorefrontImageKind }>;
}

@Injectable()
export class StorefrontMediaManifestService {
    constructor(
        private readonly cache: StorefrontPublicCacheService,
        private readonly connection: TransactionalConnection,
        private readonly content: StorefrontContentService,
        private readonly promotion: StorefrontPromotionService,
    ) {}

    async isPublic(
        ctx: RequestContext,
        host: string,
        path: string,
        readManifest: () => Promise<StorefrontMediaManifest> = () => this.get(ctx, host),
    ): Promise<boolean> {
        // Generated cache files and private asset stores never become public by filename inference.
        if (!/^(?:preview|source)\//u.test(path) || path.split('/').some(part => part === '..')) return false;
        const manifest = await readManifest();
        return (
            manifest.channelId === String(ctx.channelId) &&
            manifest.host === host &&
            manifest.paths.includes(path)
        );
    }

    get(ctx: RequestContext, host: string): Promise<StorefrontMediaManifest> {
        return this.cache.readThrough(
            ctx,
            `media-manifest:v3:${host}`,
            STOREFRONT_MEDIA_MANIFEST_TTL_MS,
            () => this.build(ctx, host),
            { requireSharedRevision: true },
        );
    }

    peek(ctx: RequestContext, host: string): Promise<StorefrontMediaManifest | undefined> {
        return this.cache.peek(ctx, `media-manifest:v3:${host}`);
    }

    private async build(ctx: RequestContext, host: string): Promise<StorefrontMediaManifest> {
        const origin = new URL(`https://${host}`).origin;
        const [blocks, html, products, variants, collections, profile, posterPaths] = await Promise.all([
            this.content.findPublished(ctx, false, LanguageCode.zh_Hans),
            this.promotion.renderPublished(ctx, ''),
            this.catalogPaths(ctx, Product),
            this.catalogPaths(ctx, ProductVariant),
            this.catalogPaths(ctx, Collection),
            this.connection.getRepository(ctx, StoreProfile).findOne({
                where: { channelId: ctx.channelId },
                relations: {
                    logoAsset: { channels: true, tags: true },
                    logoOnLightAsset: { channels: true, tags: true },
                    logoOnDarkAsset: { channels: true, tags: true },
                },
            }),
            this.referralPosterPaths(ctx),
        ]);
        const paths = new Set<string>();
        const uses = new Map<string, { path: string; kind: StorefrontImageKind }>();
        const use = (path: string | null | undefined, kind: StorefrontImageKind) => {
            if (path && /^(?:preview|source)\//u.test(path)) uses.set(`${path}:${kind}`, { path, kind });
        };
        const add = (path: string | null | undefined) => {
            if (path && /^(?:preview|source)\//u.test(path) && !path.split('/').includes('..'))
                paths.add(path);
        };
        // The public branding resolver exposes these exact bound logo variants.
        // Keep channel ownership and avatar privacy even for legacy profile rows.
        if (profile && String(profile.channelId) === String(ctx.channelId)) {
            for (const asset of [profile.logoAsset, profile.logoOnLightAsset, profile.logoOnDarkAsset]) {
                if (
                    !asset?.mimeType?.startsWith('image/') ||
                    !asset?.channels?.some(channel => String(channel.id) === String(ctx.channelId)) ||
                    !Array.isArray(asset.tags) ||
                    asset.tags.some(tag => tag.value === 'customer-avatar')
                )
                    continue;
                const path =
                    asset.mimeType === 'image/svg+xml' ? asset.source : asset.preview || asset.source;
                add(path);
                for (const kind of PUBLIC_MEDIA_USES.logo) use(path, kind);
            }
        }
        for (const block of blocks) {
            const mobileImageUrl = publicHeroMobileImage(block, origin);
            for (const image of [
                block,
                ...block.items,
                ...(mobileImageUrl ? [{ imageUrl: mobileImageUrl }] : []),
            ]) {
                if (!image.imageUrl) continue;
                try {
                    const url = new URL(image.imageUrl, origin);
                    if (url.origin === origin && url.pathname.startsWith('/assets/')) {
                        const path = decodeURIComponent(url.pathname.slice('/assets/'.length));
                        add(path);
                        for (const kind of publicContentImageKinds(
                            block.type,
                            image === block || image.imageUrl === mobileImageUrl ? 'block' : 'item',
                        ))
                            use(path, kind);
                    }
                } catch {
                    /* Invalid published URLs grant no access. */
                }
            }
        }
        for (const path of promotionAssetPaths(html, origin)) add(path);
        for (const path of posterPaths) add(path);
        for (const row of [...products, ...variants, ...collections]) {
            add(row.featuredPreview);
            add(row.featuredSource);
            add(row.preview);
            add(row.source);
        }
        for (const row of [...products, ...variants]) {
            for (const path of [row.featuredPreview, row.preview]) {
                for (const kind of [...PUBLIC_MEDIA_USES.productList, ...PUBLIC_MEDIA_USES.productDetail])
                    use(path, kind);
            }
        }
        for (const row of collections) {
            for (const kind of PUBLIC_MEDIA_USES.collection) use(row.featuredPreview, kind);
        }
        return {
            channelId: String(ctx.channelId),
            host,
            paths: [...paths].sort(),
            uses: [...uses.values()].filter(item => paths.has(item.path)),
        };
    }

    // Poster artwork is configured outside normal page publication. Admit only exact,
    // enabled program/template bindings with the same asset ownership and privacy checks.
    private async referralPosterPaths(ctx: RequestContext): Promise<string[]> {
        const config = await this.connection.getRepository(ctx, ReferralProgramConfig).findOne({
            where: { channelId: ctx.channelId, enabled: true },
        });
        if (!config?.enabled || String(config.channelId) !== String(ctx.channelId)) return [];
        const presetIds = new Set<string>(referralPosterPresets.map(preset => preset.id));
        const systemIds = (config.posterTemplates ?? [...presetIds]).filter(id => presetIds.has(id));
        const assetRelations = { channels: true, tags: true } as const;
        const [templates, blocks] = await Promise.all([
            this.connection.getRepository(ctx, ReferralPosterTemplate).find({
                where: { channelId: ctx.channelId, enabled: true },
                relations: {
                    posterBackgroundAsset: assetRelations,
                    shareBackgroundAsset: assetRelations,
                },
            }),
            systemIds.length
                ? this.connection.getRepository(ctx, StorefrontContentBlock).find({
                      where: { channelId: ctx.channelId, code: In(systemIds.map(referralPosterContentCode)) },
                      relations: { imageAsset: assetRelations },
                  })
                : [],
        ]);
        const assets = templates
            .filter(template => template.enabled && String(template.channelId) === String(ctx.channelId))
            .flatMap(template => [template.posterBackgroundAsset, template.shareBackgroundAsset]);
        for (const block of blocks) {
            const settings = block.settings;
            const id = settings?.templateId;
            if (
                String(block.channelId) === String(ctx.channelId) &&
                settings?.purpose === 'referral-system-poster' &&
                typeof id === 'string' &&
                systemIds.includes(id) &&
                block.code === referralPosterContentCode(id)
            )
                assets.push(block.imageAsset);
        }
        return assets.flatMap(asset =>
            asset?.mimeType?.startsWith('image/') &&
            asset.channels?.some(channel => String(channel.id) === String(ctx.channelId)) &&
            Array.isArray(asset.tags) &&
            !asset.tags.some(tag => tag.value === 'customer-avatar')
                ? [asset.source, asset.preview]
                : [],
        );
    }

    private async catalogPaths(
        ctx: RequestContext,
        entity: typeof Product | typeof ProductVariant | typeof Collection,
    ): Promise<CatalogAssetRow[]> {
        const query = this.connection
            .getRepository(ctx, entity)
            .createQueryBuilder('item')
            .innerJoin('item.channels', 'channel', 'channel.id = :channelId', { channelId: ctx.channelId })
            .leftJoin('item.featuredAsset', 'featured')
            .leftJoin('item.assets', 'orderedAsset')
            .leftJoin('orderedAsset.asset', 'asset')
            .select('featured.preview', 'featuredPreview')
            .addSelect('featured.source', 'featuredSource')
            .addSelect('asset.preview', 'preview')
            .addSelect('asset.source', 'source')
            .distinct(true)
            .limit(MAX_CATALOG_ROWS + 1);
        if (entity === Collection) query.andWhere('item.isPrivate = :isPrivate', { isPrivate: false });
        else query.andWhere('item.enabled = :enabled AND item.deletedAt IS NULL', { enabled: true });
        if (entity === ProductVariant) {
            query
                .innerJoin(
                    'item.product',
                    'product',
                    'product.enabled = :enabled AND product.deletedAt IS NULL',
                    { enabled: true },
                )
                .innerJoin('product.channels', 'productChannel', 'productChannel.id = :channelId', {
                    channelId: ctx.channelId,
                });
        }
        const rows = await query.getRawMany<CatalogAssetRow>();
        if (rows.length > MAX_CATALOG_ROWS)
            throw new Error('Public media manifest exceeds its bounded catalog size');
        return rows;
    }
}
