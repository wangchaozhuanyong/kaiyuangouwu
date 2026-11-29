import type { MdacOfficialPayload } from './mdac-submission.types';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { MdacHttpSubmitter } from './mdac-http-submitter';

const payload: MdacOfficialPayload = {
    name: 'ZHANG SAN',
    passNo: 'E12345678',
    nationality: 'CHN',
    pob: 'CHN',
    dob: '01/01/1990',
    sex: '1',
    passExpDte: '01/01/2032',
    email: 'traveler@example.com',
    region: '86',
    mobile: '13800138000',
    arrDt: '20/12/2026',
    depDt: '29/12/2026',
    vesselNm: 'MH123',
    trvlMode: '1',
    embark: 'CHN',
    accommodationStay: '01',
    accommodationAddress1: '1 JALAN BUKIT BINTANG',
    accommodationAddress2: '',
    accommodationState: '14',
    accommodationPostcode: '55100',
    accommodationCity: 'KUALA LUMPUR',
};

const formPage = `<html><body>
<form method="post" name="permohonan" action="/mdac/register;jsessionid=ABC123">
<input type="hidden" name="_sourcePage" value="SOURCE-TOKEN" />
<input type="hidden" name="__fp" value="FINGERPRINT-TOKEN" />
</form></body></html>`;

function response(body: string, cookies: string[] = ['JSESSIONID=ABC123; Path=/mdac']) {
    return {
        ok: true,
        status: 200,
        headers: {
            get: (name: string) => (name === 'content-type' ? 'text/html' : null),
            getSetCookie: () => cookies,
        },
        text: () => Promise.resolve(body),
        arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)),
    } as unknown as Response;
}

afterEach(() => {
    vi.unstubAllGlobals();
});

describe('MDAC http submitter', () => {
    it('captures the session and hidden tokens without submitting', async () => {
        const fetchMock = vi.fn(() => Promise.resolve(response(formPage)));
        vi.stubGlobal('fetch', fetchMock);
        const log: string[] = [];
        const outcome = await new MdacHttpSubmitter({ dryRun: true }).submit(payload, log);
        expect(outcome.status).toBe('MANUAL');
        expect(log.join('\n')).toContain('tokens captured');
        // One form request plus the slider trail call; the registration post is skipped.
        expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('posts the official field names with both tokens and reports the receipt', async () => {
        const acknowledgement = `<html><body>
            <p>Thank you. PIN: AB12CD34</p>
            <p>Reference No: MDAC998877</p>
            <a href="/mdac/receipt?id=MDAC998877.pdf">Download</a>
        </body></html>`;
        const calls: Array<{ url: string; body?: string }> = [];
        const fetchMock = vi.fn((input: string | URL, init?: RequestInit) => {
            const url = String(input);
            calls.push({ url, body: typeof init?.body === 'string' ? init.body : undefined });
            if (url.endsWith('/mdac/captcha')) return Promise.resolve(response('{"success":true}'));
            if (url.includes('.pdf')) return Promise.resolve(response('%PDF-1.4 receipt'));
            if (url.includes('register')) {
                return Promise.resolve(response(calls.length === 1 ? formPage : acknowledgement));
            }
            return Promise.resolve(response(''));
        });
        vi.stubGlobal('fetch', fetchMock);
        const log: string[] = [];
        const outcome = await new MdacHttpSubmitter({ dryRun: false }).submit(payload, log);
        expect(outcome.status).toBe('DONE');
        if (outcome.status !== 'DONE') return;
        expect(outcome.pin).toBe('AB12CD34');
        expect(outcome.referenceNo).toBe('MDAC998877');

        const registration = calls.find(call => call.body?.includes('submitRegistration=Submit'));
        expect(registration?.body).toContain('_sourcePage=SOURCE-TOKEN');
        expect(registration?.body).toContain('__fp=FINGERPRINT-TOKEN');
        expect(registration?.body).toContain('confirmEmail=traveler%40example.com');
        expect(registration?.body).toContain('accommodationCity=KUALA+LUMPUR');
    });

    it('keeps an unrecognised response for a human instead of claiming success', async () => {
        let opened = false;
        const fetchMock = vi.fn((input: string | URL) => {
            const url = String(input);
            if (url.includes('register') && !url.includes('captcha') && !opened) {
                opened = true;
                return Promise.resolve(response(formPage));
            }
            return Promise.resolve(response('<html><body>Service maintenance</body></html>'));
        });
        vi.stubGlobal('fetch', fetchMock);
        const log: string[] = [];
        const outcome = await new MdacHttpSubmitter({ dryRun: false }).submit(payload, log);
        expect(outcome.status).toBe('FAILED');
        if (outcome.status !== 'FAILED') return;
        expect(outcome.detail).toContain('not recognised');
        expect(outcome.html).toContain('Service maintenance');
    });
});
