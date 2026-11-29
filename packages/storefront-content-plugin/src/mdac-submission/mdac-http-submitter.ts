import type { MdacOfficialPayload } from './mdac-submission.types';

export const mdacFormUrl = 'https://imigresen-online.imi.gov.my/mdac/register';

export type MdacHttpOutcome =
    | {
          status: 'DONE';
          referenceNo: string;
          pin: string;
          pdf?: Buffer;
          receiptMime?: string;
          log: string[];
      }
    | {
          status: 'FAILED';
          reason: 'captcha' | 'validation' | 'network' | 'unknown';
          detail: string;
          html?: string;
          log: string[];
      }
    | { status: 'MANUAL'; detail: string; html?: string; log: string[] };

const timeoutMs = 45_000;

/**
 * Posts the registration form without a browser. The page's slider is verified
 * client side only, so the server needs the session cookie plus the hidden
 * `_sourcePage` / `__fp` tokens, which are scraped from the rendered form.
 */
export class MdacHttpSubmitter {
    constructor(private readonly options: { dryRun: boolean; proxy?: string }) {}

    async submit(payload: MdacOfficialPayload, log: string[]): Promise<MdacHttpOutcome> {
        try {
            const form = await this.openForm(log);
            if (!form) return { status: 'FAILED', reason: 'network', detail: 'form not reachable', log };

            await this.postTrail(form, log);
            const body = this.buildBody(form, payload);
            log.push(`official fields prepared (${Object.keys(body).length} fields)`);

            if (this.options.dryRun) {
                return {
                    status: 'MANUAL',
                    detail: 'dry run: tokens and session captured, submit skipped',
                    log,
                };
            }
            return await this.postRegistration(form, body, log);
        } catch (error) {
            log.push(`driver error: ${describe(error)}`);
            return { status: 'FAILED', reason: 'network', detail: describe(error), log };
        }
    }

    private async openForm(log: string[]) {
        const response = await fetch(mdacFormUrl, {
            headers: { Accept: 'text/html', 'User-Agent': userAgent },
            redirect: 'follow',
            signal: AbortSignal.timeout(timeoutMs),
        });
        if (!response.ok) {
            log.push(`form request failed with ${response.status}`);
            return;
        }
        const html = await response.text();
        const cookies = cookieHeader(response);
        const action = decodeEntities(/<form[^>]*name="permohonan"[^>]*action="([^"]+)"/u.exec(html)?.[1] ?? '');
        const sourcePage = /name="_sourcePage"\s+value="([^"]*)"/u.exec(html)?.[1] ?? '';
        const fingerprint = /name="__fp"\s+value="([^"]*)"/u.exec(html)?.[1] ?? '';
        if (!action || !sourcePage) {
            log.push('form tokens missing from the rendered page');
            return;
        }
        log.push(`form opened (${html.length} bytes, tokens captured)`);
        return { action: new URL(action, mdacFormUrl).href, cookies, sourcePage, fingerprint };
    }

    /** Mirrors the slider's own verification call so the session records a solved puzzle. */
    private async postTrail(form: FormShape, log: string[]) {
        try {
            const response = await fetch(new URL('/mdac/captcha', mdacFormUrl).href, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/x-www-form-urlencoded',
                    'User-Agent': userAgent,
                    Cookie: form.cookies,
                    Referer: mdacFormUrl,
                    'X-Requested-With': 'XMLHttpRequest',
                },
                body: new URLSearchParams({
                    datas: JSON.stringify([3, 6, 10, 15, 21, 28, 36, 45, 55, 66, 78, 91, 105, 120]),
                }).toString(),
                signal: AbortSignal.timeout(timeoutMs),
            });
            log.push(`captcha trail posted (${response.status})`);
        } catch (error) {
            log.push(`captcha trail failed: ${describe(error)}`);
        }
    }

    private buildBody(form: FormShape, payload: MdacOfficialPayload): Record<string, string> {
        return {
            name: payload.name,
            passNo: payload.passNo,
            dob: payload.dob,
            nationality: payload.nationality,
            pob: payload.pob,
            sex: payload.sex,
            passExpDte: payload.passExpDte,
            email: payload.email,
            confirmEmail: payload.email,
            region: payload.region,
            mobile: payload.mobile,
            arrDt: payload.arrDt,
            depDt: payload.depDt,
            vesselNm: payload.vesselNm,
            trvlMode: payload.trvlMode,
            embark: payload.embark,
            accommodationStay: payload.accommodationStay,
            accommodationAddress1: payload.accommodationAddress1,
            accommodationAddress2: payload.accommodationAddress2,
            accommodationState: payload.accommodationState,
            accommodationPostcode: payload.accommodationPostcode,
            accommodationCity: payload.accommodationCity,
            sliderCapture: '',
            hdCurrLang: 'ms',
            _sourcePage: form.sourcePage,
            __fp: form.fingerprint,
            submitRegistration: 'Submit',
        };
    }

    private async postRegistration(
        form: FormShape,
        body: Record<string, string>,
        log: string[],
    ): Promise<MdacHttpOutcome> {
        const response = await fetch(form.action, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/x-www-form-urlencoded',
                'User-Agent': userAgent,
                Cookie: form.cookies,
                Referer: mdacFormUrl,
                Origin: new URL(mdacFormUrl).origin,
            },
            body: new URLSearchParams(body).toString(),
            redirect: 'follow',
            signal: AbortSignal.timeout(timeoutMs),
        });
        const html = await response.text();
        const text = visibleText(html);
        log.push(`submit returned ${response.status} (${html.length} bytes)`);

        if (/verify the captcha|invalid captcha|security code|sahkan/i.test(html)) {
            return { status: 'FAILED', reason: 'captcha', detail: 'captcha rejected', log };
        }
        const accepted = /acknowledg|terima kasih|thank you|rujukan|pin/i.test(text);
        if (!accepted) {
            const rejection = /alert\("([^"]{3,120})"\)/u.exec(html)?.[1];
            return {
                status: 'FAILED',
                reason: rejection ? 'validation' : 'unknown',
                detail: (rejection ?? 'submit response not recognised as an acknowledgement').slice(0, 200),
                html,
                log,
            };
        }
        const pin =
            /\b(?:PIN|Pin)\b[^A-Za-z0-9]{0,12}([A-Z0-9]{8,20})/u.exec(text)?.[1] ??
            /(?:pin|kod|rujukan)[^A-Za-z0-9]{0,12}([A-Z0-9]{8,20})/iu.exec(text)?.[1] ??
            '';
        const referenceNo =
            /reference(?:\s*(?:no\.?|number))?[^A-Za-z0-9]{0,6}([A-Z0-9-]{6,24})/iu.exec(text)?.[1] ??
            /(?:rujukan|no\.?\s*rujukan)[^A-Za-z0-9]{0,14}([A-Z0-9-]{6,24})/iu.exec(text)?.[1] ??
            pin;
        const pdf = await this.downloadReceipt(html, form);
        if (!pin && !referenceNo) {
            return { status: 'MANUAL', detail: 'acknowledgement without a readable PIN', html, log };
        }
        return {
            status: 'DONE',
            referenceNo: referenceNo || pin,
            pin: pin || referenceNo,
            pdf: pdf?.bytes,
            receiptMime: pdf?.mime,
            log,
        };
    }

    private async downloadReceipt(html: string, form: FormShape) {
        const links = [...html.matchAll(/href="([^"]+)"/gu)]
            .map(match => decodeEntities(match[1]))
            .filter(href => /pdf|cetak|print|receipt|acknowledg|muat.?turun|download/iu.test(href));
        for (const href of links.slice(0, 4)) {
            try {
                const response = await fetch(new URL(href, form.action).href, {
                    headers: { 'User-Agent': userAgent, Cookie: form.cookies, Referer: form.action },
                    signal: AbortSignal.timeout(timeoutMs),
                });
                if (!response.ok) continue;
                const bytes = Buffer.from(await response.arrayBuffer());
                if (bytes.length < 800) continue;
                return { bytes, mime: response.headers.get('content-type') ?? 'application/pdf' };
            } catch {
                continue;
            }
        }
    }
}

interface FormShape {
    action: string;
    cookies: string;
    sourcePage: string;
    fingerprint: string;
}

const userAgent =
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) ' +
    'Chrome/131.0.0.0 Safari/537.36';

function cookieHeader(response: Response) {
    const store = (response.headers as Headers & { getSetCookie?: () => string[] }).getSetCookie?.() ?? [];
    return store
        .map(item => item.split(';')[0])
        .filter(Boolean)
        .join('; ');
}

function decodeEntities(value: string) {
    return value.replace(/&amp;/gu, '&').replace(/&quot;/gu, '"').replace(/&#39;/gu, "'");
}

function visibleText(html: string) {
    return html
        .replace(/<script[\s\S]*?<\/script>/giu, ' ')
        .replace(/<style[\s\S]*?<\/style>/giu, ' ')
        .replace(/<[^>]+>/gu, ' ')
        .replace(/\s+/gu, ' ');
}

function describe(error: unknown) {
    if (error instanceof Error) return error.message.split('\n')[0].slice(0, 300);
    return String(error).slice(0, 300);
}
