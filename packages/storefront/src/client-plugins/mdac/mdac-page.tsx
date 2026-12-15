// organize-imports-ignore -- Keep ESLint type import grouping.
import type { StorefrontLanguage } from '../../types';
import {
    ArrowUpRight,
    BookUser,
    Camera,
    Check,
    ChevronRight,
    CircleAlert,
    Flower2,
    Image,
    PenLine,
    Plus,
    ShieldCheck,
    UserMinus,
    UserRound,
} from 'lucide-react';
import {
    useEffect,
    useId,
    useRef,
    useState,
    type ChangeEvent,
    type ComponentProps,
    type FormEvent,
} from 'react';

import { useDesktopLayout } from '../../desktop-layout';
import { Sheet, SubpageBody } from '../../storefront-ui/page-shell';
import { StandaloneToolHeader } from '../../storefront-ui/standalone-tool-header';

import './mdac.css';
import { MdacFieldHelp } from './field-help';
import { isTicketFlightNumber, matchesScheduledArrival, type MdacFlight } from './flight-lookup';
import { MdacFlightPicker, type MdacFlightService } from './flight-picker';
import { MdacHotelPicker, type MdacHotel } from './hotel-picker';
import { MdacSelect } from './mdac-select';
import {
    AIR_TRAVEL,
    contactFields,
    disableDraftSaving,
    draftSavingPreference,
    emptyDraft,
    exportConfig,
    HOTEL_STAY,
    invalidPersonalField,
    invalidTripDate,
    isIsoDate,
    lodgingFields,
    malaysiaToday,
    normalizeFlightNumber,
    OFFICIAL_URL,
    PassportReadError,
    persistDraft,
    personalFields,
    readDraft,
    STORAGE_KEY,
    suggestedDepartureDate,
    travelFields,
    type Draft,
    type Field,
    type Fields,
} from './model';
import { MdacReviewBoard } from './review-board';
import { MdacSubmitPanel } from './submit-panel';

const lodgingAddressFields = lodgingFields.slice(1);
const stateNamesZh: Record<string, string> = {
    '01': '柔佛',
    '02': '吉打',
    '03': '吉兰丹',
    '04': '马六甲',
    '05': '森美兰',
    '06': '彭亨',
    '07': '槟城',
    '08': '霹雳',
    '09': '玻璃市',
    '10': '雪兰莪',
    '11': '登嘉楼',
    '12': '沙巴',
    '13': '砂拉越',
    '14': '吉隆坡联邦直辖区',
    '15': '纳闽联邦直辖区',
    '16': '布城联邦直辖区',
};
const flightUnavailable: [string, string] = [
    '当前店铺暂时无法核验航班。可稍后重试，或前往移民局官网自行登记。',
    'Flight verification is unavailable in this store. Try again later or register directly on the official site.',
];

interface ValidationIssue {
    key: string;
    text: [zh: string, en: string];
    traveler?: number;
}

function hasLodgingDetails(fields: Fields): boolean {
    return lodgingAddressFields.some(field => Boolean(fields[field.key]?.trim()));
}

function hotelAddressFields(hotel: MdacHotel): Fields {
    return {
        accommodationAddress1: hotel.address,
        accommodationAddress2: hotel.address2 ?? '',
        accommodationState: hotel.state,
        accommodationCity: hotel.city,
        accommodationPostcode: hotel.postcode,
    };
}

export function MdacPage({
    language: initialLanguage,
    onBack,
    storeName,
    flightService,
    submissionService,
}: {
    language: StorefrontLanguage;
    onBack?: () => void;
    storeName?: string;
    flightService?: MdacFlightService;
    submissionService?: ComponentProps<typeof MdacSubmitPanel>['service'];
}) {
    const [chosenLanguage, setChosenLanguage] = useState<StorefrontLanguage>();
    const language = chosenLanguage ?? initialLanguage;
    const desktop = useDesktopLayout();
    const t = (zh: string, en: string) => (language === 'zh' ? zh : en);
    const [draft, setDraft] = useState<Draft>(() => {
        const initial = readDraft() ?? emptyDraft();
        const suggested = suggestedDepartureDate(initial.shared.arrDt ?? '');
        if (initial.shared.depDt || !suggested) return initial;
        return { ...initial, shared: { ...initial.shared, depDt: suggested }, departureSource: 'suggested' };
    });
    const [preference] = useState(draftSavingPreference);
    const [remember, setRemember] = useState(preference === true);
    const [saved, setSaved] = useState(() => Boolean(readDraft()));
    const [storageFailed, setStorageFailed] = useState(preference === null);
    const [privacyOpen, setPrivacyOpen] = useState(false);
    const [traveler, setTraveler] = useState(0);
    const [step, setStep] = useState(0);
    const [busy, setBusy] = useState(false);
    const [message, setMessage] = useState('');
    const [validationIssue, setValidationIssue] = useState<ValidationIssue>();
    const [checkDeparture, setCheckDeparture] = useState(false);
    const [flightReviewed, setFlightReviewed] = useState(false);
    const [arrivalAirport, setArrivalAirport] = useState('');
    const [selectedFlight, setSelectedFlight] = useState<MdacFlight | null>(null);
    const [suggestedHotel, setSuggestedHotel] = useState<MdacHotel | null>(null);
    const [selectedHotelName, setSelectedHotelName] = useState('');
    const [editingLodgingManually, setEditingLodgingManually] = useState(false);
    const [restoredLodging, setRestoredLodging] = useState(() => hasLodgingDetails(draft.shared));
    const [confirmedTrip, setConfirmedTrip] = useState(false);
    const legacyAddress =
        restoredLodging &&
        draft.shared.accommodationStay === HOTEL_STAY &&
        draft.shared.accommodationAddress2 === undefined &&
        lodgingAddressFields.slice(1).every(field => !draft.shared[field.key]?.trim())
            ? draft.shared.accommodationAddress1
            : '';
    const lodgingDraft = legacyAddress ? { ...draft.shared } : draft.shared;
    if (legacyAddress) {
        for (const field of lodgingAddressFields) delete lodgingDraft[field.key];
    }
    // Keep suggested addresses separate from saved trip details until confirmation.
    const tripValues = suggestedHotel
        ? { ...lodgingDraft, ...hotelAddressFields(suggestedHotel) }
        : lodgingDraft;
    const canSuggestHotel = !suggestedHotel && !editingLodgingManually && !hasLodgingDetails(lodgingDraft);
    const fieldId = useId();
    const heading = useRef<HTMLHeadingElement>(null);
    const editField = useRef<string | null>(null);
    const previousStep = useRef(step);
    useEffect(() => {
        if (step !== previousStep.current || validationIssue) {
            previousStep.current = step;
            const key = validationIssue?.key ?? editField.current;
            const target = key ? document.getElementById(fieldId + '-' + key) : heading.current;
            editField.current = null;
            target?.focus({ preventScroll: true });
            const scrollTarget = step === 2 && !key ? target?.closest('.mdac-page') : target;
            scrollTarget?.scrollIntoView?.({ block: 'start' });
        }
    }, [step, fieldId, validationIssue]);
    const byAir = draft.shared.trvlMode === AIR_TRAVEL;
    const flight = normalizeFlightNumber(draft.shared.vesselNm ?? '');
    const flightLookup = byAir ? flightService : undefined;
    const flightSearch = { arrivalDate: draft.shared.arrDt ?? '', arrivalAirport, flightNumber: flight };
    const validFlight = isTicketFlightNumber(flight);
    const showFlightHint = byAir && flightReviewed && flight && !validFlight;
    const generation = useRef(0);
    const imageInput = useRef<HTMLInputElement>(null);
    const albumInput = useRef<HTMLInputElement>(null);
    const scanController = useRef<AbortController | null>(null);
    const rememberRef = useRef(remember);
    rememberRef.current = remember;
    useEffect(
        () => () => {
            generation.current++;
            scanController.current?.abort();
        },
        [],
    );
    useEffect(() => {
        const onStorage = (event: StorageEvent) => {
            if (event.key === STORAGE_KEY || event.key === null) {
                // Another tab's deletion or edit must never be silently overwritten.
                setRemember(false);
                rememberRef.current = false;
                setSaved(false);
                setMessage(
                    t(
                        '其他页面已更改本机草稿，当前输入已保留，请核对后重新选择保存。',
                        'Another tab changed the draft. Review this page before enabling local saving again.',
                    ),
                );
            }
        };
        window.addEventListener('storage', onStorage);
        return () => window.removeEventListener('storage', onStorage);
    }, [language]);
    function save(next: Draft, keep = remember) {
        setDraft(next);
        if (keep && draftSavingPreference() === false) {
            setRemember(false);
            rememberRef.current = false;
            setSaved(false);
            return true;
        }
        if (keep && !persistDraft(next, true)) {
            setStorageFailed(true);
            setSaved(false);
            setMessage(
                t(
                    '浏览器无法保存资料，请保持此页打开。',
                    'Local storage is unavailable. Keep this page open.',
                ),
            );
            return false;
        }
        if (keep) {
            setStorageFailed(false);
            setSaved(true);
        }
        return true;
    }
    function update(field: Field, value: string, personal: boolean) {
        if (
            field.key === validationIssue?.key ||
            (validationIssue?.key === 'depDt' && field.key === 'arrDt') ||
            (validationIssue?.key === 'vesselNm' && ['arrDt', 'trvlMode'].includes(field.key))
        ) {
            setValidationIssue(undefined);
        }
        const editingLodging = !personal && lodgingFields.includes(field);
        if (editingLodging) {
            setRestoredLodging(false);
            setEditingLodgingManually(field.key !== 'accommodationStay');
            setSelectedHotelName('');
            setSuggestedHotel(null);
        }
        const next = personal
            ? {
                  ...draft,
                  travelers: draft.travelers.map((item, index) =>
                      index === traveler ? { ...item, [field.key]: value } : item,
                  ),
              }
            : { ...draft, shared: { ...draft.shared, [field.key]: value } };
        if (
            editingLodging &&
            (field.key === 'accommodationAddress1' || legacyAddress) &&
            next.shared.accommodationAddress2 === undefined
        ) {
            // An explicit blank second line distinguishes a deliberate edit from old address-only drafts.
            next.shared.accommodationAddress2 = '';
        }
        if (!personal && field.key === 'arrDt' && value !== draft.shared.arrDt) {
            const { arrDt, depDt } = draft.shared;
            // Drafts saved before the source was tracked stored only the calculated date.
            const legacySuggestion =
                draft.departureSource === undefined && depDt === suggestedDepartureDate(arrDt);
            if (!depDt || draft.departureSource === 'suggested' || legacySuggestion) {
                next.shared.depDt = suggestedDepartureDate(value);
                next.departureSource = 'suggested';
                setCheckDeparture(false);
            } else {
                setCheckDeparture(true);
            }
        }
        if (!personal && field.key === 'depDt') {
            next.departureSource = 'manual';
            setCheckDeparture(false);
        }
        if (!personal && field.key === 'vesselNm') {
            setFlightReviewed(false);
            if (normalizeFlightNumber(value) !== flight) setSelectedFlight(null);
        }
        if (
            !personal &&
            (field.key === 'arrDt' || field.key === 'trvlMode') &&
            value !== draft.shared[field.key]
        ) {
            setSelectedFlight(null);
        }
        save(next);
    }
    function selectHotel(hotel: MdacHotel) {
        setSelectedHotelName(hotel.name);
        setSuggestedHotel(null);
        setRestoredLodging(false);
        save({ ...draft, shared: { ...draft.shared, ...hotelAddressFields(hotel) } });
    }
    function rejectProfileAddress(event: FormEvent<HTMLElement>) {
        const control = event.target;
        if (!(control instanceof HTMLInputElement || control instanceof HTMLSelectElement)) return;
        const key = control.closest<HTMLElement>('[data-field]')?.dataset.field;
        if (!key || !control.matches(':is(:autofill, :-webkit-autofill)')) return;
        // Browser address profiles can override autocomplete="off". Keep the trip's value.
        control.value = tripValues[key] ?? '';
        event.stopPropagation();
    }
    function normalizeFlight() {
        if (byAir && flight !== (draft.shared.vesselNm ?? '')) {
            save({ ...draft, shared: { ...draft.shared, vesselNm: flight } });
        }
        setFlightReviewed(true);
    }
    async function scan(file: File) {
        setValidationIssue(undefined);
        const current = ++generation.current;
        const controller = new AbortController();
        scanController.current = controller;
        const timeout = window.setTimeout(() => {
            if (current !== generation.current || controller.signal.aborted) return;
            controller.abort();
            setBusy(false);
            setMessage(
                t('识别超时，请重试或手动填写。', 'Recognition timed out. Retry or enter details manually.'),
            );
        }, 60000);
        setBusy(true);
        setMessage(t('正在本机识别护照…', 'Reading the passport on this device…'));
        try {
            const { readPassport } = await import('./ocr');
            const recognized = await readPassport(file, controller.signal);
            if (current !== generation.current || controller.signal.aborted) return;
            const updated = save(
                {
                    ...draft,
                    travelers: draft.travelers.map((item, index) =>
                        index === traveler ? { ...item, ...recognized } : item,
                    ),
                },
                rememberRef.current,
            );
            if (updated)
                setMessage(
                    recognized.pob
                        ? t(
                              '识别完成，已根据护照出生地点匹配出生国家／地区。请逐项核对，尤其是出生年份和出生地。',
                              'Recognition complete. The birth country / region was matched from the passport’s birth field. ' +
                                  'Review every field, especially birth year and birthplace.',
                          )
                        : t(
                              '护照资料识别完成；出生地未能可靠识别，请补充或核对出生国家／地区，并逐项检查其他资料。',
                              'Passport details read. Birthplace could not be read reliably; enter or check the birth country / region and review the other fields.',
                          ),
                );
        } catch (error) {
            if (current === generation.current && !controller.signal.aborted)
                setMessage(
                    error instanceof PassportReadError && error.code === 'image'
                        ? t(
                              '请选择不超过 10 MB 的 JPG、PNG 或 WebP 照片。',
                              'Choose a JPG, PNG or WebP image up to 10 MB.',
                          )
                        : error instanceof PassportReadError && error.code === 'recognition'
                          ? t(
                                '未能完整识别护照底部两行机读码。请拍清资料页、避免反光，或手动填写。',
                                'Could not verify both MRZ lines. Retake a clear data-page photo without glare, or enter details manually.',
                            )
                          : t(
                                '本机识别组件或照片加载失败，请重试，或手动填写。',
                                'The local recognition engine or image could not load. Retry or enter details manually.',
                            ),
                );
        } finally {
            window.clearTimeout(timeout);
            if (current === generation.current) setBusy(false);
            if (imageInput.current) imageInput.current.value = '';
        }
    }
    function advance(event: FormEvent) {
        event.preventDefault();
        if (step === 2) return;
        setMessage('');
        setValidationIssue(undefined);
        const today = malaysiaToday();
        if (step === 0) {
            for (const [index, person] of draft.travelers.entries()) {
                const field = invalidPersonalField(person, today);
                if (!field) continue;
                const number = index + 1;
                setTraveler(index);
                setValidationIssue({
                    key: field.key,
                    traveler: index,
                    text: [
                        `请核对旅客 ${number} 的${field.zh}。`,
                        `Check the ${field.en.toLowerCase()} for Traveler ${number}.`,
                    ],
                });
                return;
            }
        }
        if (step === 1) {
            const { arrDt, depDt } = draft.shared;
            const dateIssue = invalidTripDate(draft.shared, today);
            if (dateIssue === 'arrDt') {
                setValidationIssue({
                    key: dateIssue,
                    text: isIsoDate(arrDt)
                        ? [
                              '抵达日期已过，请填写马来西亚当地的实际抵达日期。',
                              'The arrival date has passed. Enter your actual arrival date in Malaysia.',
                          ]
                        : ['请填写有效的抵达日期。', 'Enter a valid arrival date.'],
                });
                return;
            }
            if (dateIssue === 'depDt') {
                setValidationIssue({
                    key: dateIssue,
                    text: isIsoDate(depDt)
                        ? ['离境日期不能早于抵达日期。', 'The departure date cannot be before arrival.']
                        : ['请填写有效的离境日期。', 'Enter a valid departure date.'],
                });
                return;
            }
            const expiredTraveler = draft.travelers.findIndex(person => person.passExpDte <= arrDt);
            if (expiredTraveler >= 0) {
                const number = expiredTraveler + 1;
                setValidationIssue({
                    key: 'arrDt',
                    traveler: expiredTraveler,
                    text: [
                        `旅客 ${number} 的护照到期日必须晚于抵达日期。请核对这两个日期。`,
                        `Traveler ${number}'s passport must expire after arrival. Check both dates.`,
                    ],
                });
                return;
            }
            if (byAir) {
                if (!validFlight) {
                    setValidationIssue({
                        key: 'vesselNm',
                        text: [
                            '请填写机票上的有效航班号，例如 MH123。',
                            'Enter a valid flight number from your ticket, for example MH123.',
                        ],
                    });
                    return;
                }
                if (!flightLookup) {
                    setValidationIssue({ key: 'vesselNm', text: flightUnavailable });
                    return;
                }
                if (!matchesScheduledArrival(selectedFlight, flightSearch)) {
                    setValidationIssue({
                        key: 'vesselNm',
                        text: [
                            '请查找并选择与抵达日期、机场和机票航班号一致的航班。',
                            'Find and select a flight matching your arrival date, airport and ticket number.',
                        ],
                    });
                    return;
                }
            }
            normalizeFlight();
            setConfirmedTrip(false);
            const delta = (Date.parse(arrDt) - Date.parse(today)) / 86400000;
            if (delta > 2) {
                setMessage(
                    t(
                        '当前超出官网三天填报窗口，请临近抵达时再提交。可继续核对并保存草稿。',
                        'Outside the official three-day filing window. Review and save a draft for later.',
                    ),
                );
            }
        }
        setStep(step + 1);
    }
    function download() {
        if (!confirmedTrip) return;
        const blob = new Blob([JSON.stringify(exportConfig(draft), null, 2)], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = 'mdac-travelers.json';
        link.click();
        window.setTimeout(() => URL.revokeObjectURL(url), 1000);
        setMessage(
            t(
                '资料已导出到你的设备。请在官网填表脚本的 Import 中导入文件内容。',
                'Exported to your device. Paste the file contents into Import in the official-page userscript.',
            ),
        );
    }
    function clear() {
        generation.current++;
        scanController.current?.abort();
        setBusy(false);
        setRemember(false);
        rememberRef.current = false;
        setSaved(false);
        setPrivacyOpen(false);
        setTraveler(0);
        setStep(0);
        setCheckDeparture(false);
        setFlightReviewed(false);
        setArrivalAirport('');
        setSelectedFlight(null);
        setSuggestedHotel(null);
        setSelectedHotelName('');
        setEditingLodgingManually(false);
        setRestoredLodging(false);
        setConfirmedTrip(false);
        setValidationIssue(undefined);
        if (imageInput.current) imageInput.current.value = '';
        save(emptyDraft(), false);
        const cleared = disableDraftSaving();
        setStorageFailed(!cleared);
        setMessage(
            cleared
                ? t(
                      '本站本机草稿已清除。已下载文件与脚本中的资料需分别删除。',
                      'Local site draft cleared. Delete downloaded files and userscript data separately.',
                  )
                : t(
                      '当前输入已清空，浏览器未能确认本机设置。请在浏览器设置中检查本站数据。',
                      'Page inputs cleared. The browser could not confirm local storage settings. Check this site’s data in your browser.',
                  ),
        );
    }
    function changeRetention(keep: boolean) {
        const ok = keep ? persistDraft(draft, true) : disableDraftSaving();
        rememberRef.current = keep && ok;
        setRemember(keep && ok);
        setSaved(keep && ok);
        setStorageFailed(!ok);
        setMessage(
            ok
                ? ''
                : t(
                      '浏览器无法更新本机草稿设置，请查看浏览器的站点存储设置。',
                      'Could not update the draft. Check the browser’s site storage settings.',
                  ),
        );
    }
    function chooseImage(event: ChangeEvent<HTMLInputElement>) {
        const file = event.currentTarget.files?.[0];
        event.currentTarget.value = '';
        if (file) void scan(file);
    }
    const travelerLabels = draft.travelers.map((person, index) => {
        const number = t('旅客', 'Traveler') + ' ' + (index + 1);
        return person.name?.trim() ? number + ' · ' + person.name.trim() : number;
    });
    const visibleTravelers = travelerLabels.slice(0, 3).map((_, index) => index);
    if (traveler >= 3) visibleTravelers[2] = traveler;
    const moreTravelers = travelerLabels.flatMap((label, index) =>
        visibleTravelers.includes(index) ? [] : [[String(index), label] as const],
    );
    const travelerTitle = t('当前旅客', 'Current traveler');
    const addTravelerTitle = t('添加旅客', 'Add traveler');
    const removeTravelerTitle = t('移除此旅客', 'Remove traveler');
    function selectTraveler(index: number) {
        setValidationIssue(undefined);
        setTraveler(index);
    }
    const stepActions = (
        <div className="mdac-actions mdac-navigation">
            {step > 0 && (
                <button
                    type="button"
                    className="secondary-action type-action"
                    onClick={() => {
                        setValidationIssue(undefined);
                        setStep(step - 1);
                    }}
                >
                    {t('上一步', 'Back')}
                </button>
            )}
            {step < 2 && (
                <button className="mdac-primary type-action" type="submit" disabled={busy}>
                    {busy ? t('识别中…', 'Reading…') : t('下一步', 'Next')}
                </button>
            )}
        </div>
    );
    const fieldHelp: Record<string, string> = {
        email: t(
            '填写能收到入境卡回执的邮箱，例如 name@example.com。',
            'Use an email address that can receive your confirmation, such as name@example.com.',
        ),
        arrDt: t(
            '按马来西亚当地落地日期填写。例如 1 日 22:00 起飞、2 日凌晨 03:00 落地，填写 2 日。',
            'Enter the local date you land in Malaysia. If you take off at 22:00 on the 1st and land at 03:00 on the 2nd, enter the 2nd.',
        ),
        depDt: t(
            '以抵达当天为第 1 天，自动建议第 30 天。请按实际票据填写，获准停留期限以入境许可为准。',
            'The suggested date is day 30, counting arrival as day 1. Use the date on your ticket and follow the stay permitted at entry.',
        ),
        vesselNm: byAir
            ? t(
                  '在订票软件的订单详情中，查找实际飞抵马来西亚那一段的航班号，例如 MH123。',
                  'Find the flight number for the leg into Malaysia in your booking app, for example MH123.',
              )
            : t(
                  '请在票据或行程单上查找抵马段的交通工具编号。',
                  'Find the transport number for the leg into Malaysia on your ticket or itinerary.',
              ),
        trvlMode: t(
            '按实际进入马来西亚的方式选择。乘飞机选「飞机」，经陆路口岸入境选「LAND」，乘船选「SEA」。',
            'Choose how you enter Malaysia. Select Air if you fly in, LAND if you cross a land border, or SEA if you arrive by boat.',
        ),
        embark: t(
            '如有转机，请填写飞往马来西亚的最后一段航程从哪里出发。',
            'For a connection, enter the departure point of the last leg into Malaysia.',
        ),
    };
    function optionLabel(field: string, value: string, label: string) {
        if (field === 'region' && value === '60') return t('马来西亚 +60', 'Malaysia +60');
        if (field === 'region' && value === '86') return t('中国 +86', 'China +86');
        if (field === 'trvlMode') {
            if (value === AIR_TRAVEL) return t('飞机', 'Air');
            if (value === '2') return t('陆路', 'Land');
            if (value === '3') return t('海路', 'Sea');
        }
        if (field === 'accommodationState' && language === 'zh') return stateNamesZh[value] ?? label;
        if (field === 'embark' && value === 'CHN') return t('中国', 'China');
        if (field === 'accommodationStay') {
            if (value === HOTEL_STAY) return t('酒店', 'Hotel');
            if (value === '02') return t('亲友住所', label);
            if (value === '99') return t('其他', label);
        }
        return label;
    }
    function reviewField(field: Field) {
        const value = tripValues[field.key];
        const option = field.options?.find(([code]) => code === value);
        return option ? optionLabel(field.key, value, option[1]) : value || '—';
    }
    function fields(items: Field[], values: Fields, personal: boolean) {
        return (
            <div className="mdac-fields">
                {items.map(field => {
                    const id = `${fieldId}-${field.key}`;
                    const label = t(field.zh, field.en);
                    const help = fieldHelp[field.key];
                    const issue =
                        validationIssue?.key === field.key &&
                        (!personal || validationIssue.traveler === traveler)
                            ? validationIssue
                            : undefined;
                    const passportEdit = !personal ? issue?.traveler : undefined;
                    const verificationUnavailable = field.key === 'vesselNm' && byAir && !flightLookup;
                    const advisory =
                        field.key === 'depDt' && checkDeparture
                            ? t(
                                  '抵达日期已更改，请重新核对实际离境日期。',
                                  'Arrival has changed. Review your actual departure date.',
                              )
                            : verificationUnavailable && !issue
                              ? t(...flightUnavailable)
                              : field.key === 'vesselNm' && showFlightHint && !issue
                                ? t(
                                      '请核对航班号是否与订单一致，例如 MH123。',
                                      'Check the flight number against your booking, for example MH123.',
                                  )
                                : '';
                    const description =
                        [help && id + '-help', advisory && id + '-advisory', issue && id + '-error']
                            .filter(Boolean)
                            .join(' ') || undefined;
                    return (
                        <div className="mdac-field" key={field.key} data-field={field.key}>
                            <div className="mdac-field-heading">
                                <label htmlFor={id} className="type-label">
                                    {label}
                                    {field.optional ? t('（选填）', ' (optional)') : ''}
                                </label>
                                {help && (
                                    <MdacFieldHelp
                                        id={id + '-help'}
                                        icon={field.key === 'trvlMode' ? CircleAlert : undefined}
                                        label={t(label + '说明', label + ' help')}
                                        text={help}
                                    />
                                )}
                            </div>
                            {field.options ? (
                                <MdacSelect
                                    id={id}
                                    title={label}
                                    language={language}
                                    describedBy={description}
                                    invalid={Boolean(issue)}
                                    placeholder={t('请选择', 'Select')}
                                    options={field.options.map(([value, option]) => [
                                        value,
                                        optionLabel(field.key, value, option),
                                    ])}
                                    value={values[field.key] ?? ''}
                                    required={!field.optional}
                                    disabled={busy}
                                    onChange={value => update(field, value, personal)}
                                />
                            ) : (
                                <input
                                    id={id}
                                    aria-describedby={description}
                                    aria-invalid={issue ? true : undefined}
                                    value={values[field.key] ?? ''}
                                    required={!field.optional}
                                    disabled={busy}
                                    className="type-input"
                                    type={field.type ?? 'text'}
                                    max={field.type === 'date' ? '9999-12-31' : undefined}
                                    maxLength={field.maxLength ?? 250}
                                    autoComplete="off"
                                    pattern={field.pattern}
                                    placeholder={
                                        field.key === 'email'
                                            ? 'name@example.com'
                                            : field.key === 'vesselNm' && byAir
                                              ? 'MH123'
                                              : undefined
                                    }
                                    onInput={
                                        field.type === 'date'
                                            ? event => update(field, event.currentTarget.value, personal)
                                            : undefined
                                    }
                                    onChange={
                                        field.type !== 'date'
                                            ? event => update(field, event.target.value, personal)
                                            : undefined
                                    }
                                    onBlur={field.key === 'vesselNm' ? normalizeFlight : undefined}
                                />
                            )}
                            {advisory && (
                                <p id={id + '-advisory'} className="type-helper" role="status">
                                    {advisory}
                                </p>
                            )}
                            {issue && (
                                <p id={id + '-error'} className="type-helper mdac-field-error" role="alert">
                                    {t(...issue.text)}
                                </p>
                            )}
                            {verificationUnavailable && (
                                <a
                                    className="mdac-link type-action"
                                    href={OFFICIAL_URL}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                >
                                    {t('打开移民局官方登记页', 'Open official registration')}
                                </a>
                            )}
                            {passportEdit !== undefined && (
                                <button
                                    type="button"
                                    className="mdac-link type-action"
                                    onClick={() => {
                                        setTraveler(passportEdit);
                                        editStep(0, 'passExpDte');
                                    }}
                                >
                                    {t(
                                        `修改旅客 ${passportEdit + 1} 的护照到期日`,
                                        `Edit passport expiry for Traveler ${passportEdit + 1}`,
                                    )}
                                </button>
                            )}
                        </div>
                    );
                })}
                {personal && stepActions}
            </div>
        );
    }
    const steps = [
        t('护照资料', 'Passport details'),
        t('行程与联系', 'Travel and contact'),
        t('核对资料', 'Review details'),
    ];
    const progressLabels = language === 'en' ? ['Passport', 'Trip', 'Review'] : steps;
    const progress = (
        <ol className="mdac-steps" aria-label={t('填写进度', 'Progress')}>
            {progressLabels.map((label, index) => (
                <li key={index} className="type-meta" aria-current={index === step ? 'step' : undefined}>
                    <span aria-hidden="true">{index < step ? <Check size={14} /> : index + 1}</span>
                    {label}
                </li>
            ))}
        </ol>
    );
    const storageStatus = storageFailed
        ? t('本机存储不可用', 'Local storage unavailable')
        : remember
          ? saved
              ? t('本机草稿已保存', 'Draft saved on this device')
              : t('本机草稿已开启', 'Local draft saving is on')
          : t('本机草稿已关闭', 'Local draft saving is off');
    const draftSettingsButton = (
        <button type="button" className="mdac-link type-action" onClick={() => setPrivacyOpen(true)}>
            {t('草稿设置', 'Draft settings')}
            <ChevronRight size={16} />
        </button>
    );
    const draftSettings = (
        <div className="mdac-draft-bar">
            <div>
                <strong className="type-label">
                    {t('护照照片仅在本机识别', 'Passport photos are processed on this device')}
                </strong>
                <p className="type-helper">{storageStatus}</p>
            </div>
            {draftSettingsButton}
        </div>
    );
    const groups = [
        { title: t('联系方式', 'Contact details'), items: contactFields },
        { title: t('航班与出入境日期', 'Transport and travel dates'), items: travelFields },
        { title: t('在马来西亚的住宿', 'Accommodation in Malaysia'), items: lodgingFields },
    ];
    const flightNumberFields = travelFields.filter(field => field.key === 'vesselNm');
    function editStep(index: number, key: string) {
        setMessage('');
        setValidationIssue(undefined);
        setConfirmedTrip(false);
        editField.current = key;
        setStep(index);
    }
    const languageButton = (
        <button
            className="mdac-language type-action"
            type="button"
            aria-label={t('切换为英文', 'Switch to Chinese')}
            onClick={() => setChosenLanguage(language === 'zh' ? 'en' : 'zh')}
        >
            {t('EN', '中文')}
        </button>
    );
    const feedback = message && (
        <p className="mdac-message type-helper" role="status">
            {message}
        </p>
    );
    return (
        <main className={step === 2 ? 'page subpage mdac-page mdac-review-page' : 'page subpage mdac-page'}>
            <StandaloneToolHeader
                icon={<Flower2 />}
                title={t('马来西亚入境卡', 'Malaysia arrival card')}
                subtitle={
                    storeName ||
                    t('免登录填写，资料保存在本机浏览器', 'Guest access. Details stay in this browser.')
                }
                headingAs="strong"
                language={language}
                actions={
                    step === 2 ? (
                        <span className="mdac-review-header-actions">
                            <span className="mdac-review-progress-desktop">{progress}</span>
                            {languageButton}
                        </span>
                    ) : (
                        languageButton
                    )
                }
            />
            <SubpageBody className="mdac-body" lang={language}>
                <header className="mdac-heading">
                    {step === 2 && <div className="mdac-review-progress-mobile">{progress}</div>}
                    <div className={step === 2 ? 'mdac-review-intro' : undefined}>
                        <h1 tabIndex={-1} ref={heading}>
                            {steps[step]}
                        </h1>
                        <p className="type-body">
                            {
                                [
                                    t(
                                        '同行旅客分别填护照，共用一份行程。',
                                        'Each traveler needs a passport. Everyone shares this trip.',
                                    ),
                                    t(
                                        '请按实际票据和住宿预订填写。',
                                        'Use your actual tickets and accommodation booking.',
                                    ),
                                    t(
                                        '逐位核对护照，再确认共用行程。',
                                        'Check each passport and the shared trip details.',
                                    ),
                                ][step]
                            }
                        </p>
                    </div>
                    {step !== 2 && progress}
                </header>
                <form onSubmit={advance} aria-busy={busy} autoComplete="off">
                    {step === 0 && (
                        <>
                            <section className="mdac-travelers" aria-labelledby={fieldId + '-traveler-label'}>
                                <span
                                    className="mdac-traveler-label type-label"
                                    id={fieldId + '-traveler-label'}
                                >
                                    {travelerTitle}
                                </span>
                                <div className="mdac-traveler-toolbar">
                                    {desktop ? (
                                        <div
                                            className="mdac-traveler-list"
                                            role="radiogroup"
                                            aria-labelledby={fieldId + '-traveler-label'}
                                        >
                                            {visibleTravelers.map(index => (
                                                <label key={index} className="mdac-traveler-choice">
                                                    <input
                                                        className="visually-hidden"
                                                        type="radio"
                                                        name={fieldId + '-traveler'}
                                                        checked={traveler === index}
                                                        disabled={busy}
                                                        onChange={() => selectTraveler(index)}
                                                    />
                                                    <span className="type-label">
                                                        <Check size={16} aria-hidden="true" />
                                                        <span title={travelerLabels[index]}>
                                                            {travelerLabels[index]}
                                                        </span>
                                                    </span>
                                                </label>
                                            ))}
                                        </div>
                                    ) : (
                                        <div className="mdac-traveler-mobile">
                                            <MdacSelect
                                                id={fieldId + '-traveler'}
                                                title={travelerTitle}
                                                language={language}
                                                options={travelerLabels.map((label, index) => [
                                                    String(index),
                                                    label,
                                                ])}
                                                value={String(traveler)}
                                                disabled={busy}
                                                onChange={value => selectTraveler(Number(value))}
                                            />
                                        </div>
                                    )}
                                    <div className="mdac-actions mdac-traveler-actions">
                                        <button
                                            className="mdac-link type-action"
                                            type="button"
                                            aria-label={addTravelerTitle}
                                            disabled={busy || draft.travelers.length >= 20}
                                            onClick={() => {
                                                save({ ...draft, travelers: [...draft.travelers, {}] });
                                                selectTraveler(draft.travelers.length);
                                            }}
                                        >
                                            <Plus size={15} aria-hidden="true" />
                                            <span>{addTravelerTitle}</span>
                                        </button>
                                        {draft.travelers.length > 1 && (
                                            <button
                                                className="mdac-link type-action"
                                                type="button"
                                                aria-label={removeTravelerTitle}
                                                disabled={busy}
                                                onClick={() => {
                                                    save({
                                                        ...draft,
                                                        travelers: draft.travelers.filter(
                                                            (_, index) => index !== traveler,
                                                        ),
                                                    });
                                                    selectTraveler(0);
                                                }}
                                            >
                                                <UserMinus size={16} aria-hidden="true" />
                                                <span>{removeTravelerTitle}</span>
                                            </button>
                                        )}
                                    </div>
                                    {desktop && moreTravelers.length > 0 && (
                                        <div className="mdac-traveler-overflow">
                                            <label
                                                className="visually-hidden"
                                                htmlFor={fieldId + '-more-travelers'}
                                            >
                                                {t('更多旅客', 'More travelers')}
                                            </label>
                                            <MdacSelect
                                                id={fieldId + '-more-travelers'}
                                                title={t('更多旅客', 'More travelers')}
                                                language={language}
                                                options={moreTravelers}
                                                placeholder={t('更多', 'More')}
                                                value=""
                                                disabled={busy}
                                                onChange={value => {
                                                    if (value) selectTraveler(Number(value));
                                                }}
                                            />
                                        </div>
                                    )}
                                </div>
                            </section>
                            <section className="mdac-upload">
                                <div className="mdac-upload-main">
                                    <div className="mdac-upload-title">
                                        <div>
                                            <h2 className="type-section">
                                                {t('拍摄或上传护照资料页', 'Capture or upload your passport')}
                                            </h2>
                                            <p className="type-helper">
                                                {t(
                                                    '平放护照，拍清底部两行机读码。',
                                                    'Lay the passport flat and include both machine-readable lines.',
                                                )}
                                            </p>
                                        </div>
                                        <BookUser aria-hidden="true" size={42} />
                                    </div>
                                    <input
                                        hidden
                                        ref={imageInput}
                                        type="file"
                                        accept="image/jpeg,image/png,image/webp"
                                        capture="environment"
                                        aria-label={t('拍摄护照资料页', 'Capture passport photo')}
                                        onChange={chooseImage}
                                        disabled={busy}
                                    />
                                    <input
                                        hidden
                                        ref={albumInput}
                                        type="file"
                                        accept="image/jpeg,image/png,image/webp"
                                        aria-label={t('选择护照图片文件', 'Choose a passport image file')}
                                        onChange={chooseImage}
                                        disabled={busy}
                                    />
                                    <button
                                        type="button"
                                        className="mdac-primary mdac-photo type-action"
                                        disabled={busy}
                                        onClick={() => {
                                            const target = window.matchMedia('(pointer: coarse)').matches
                                                ? imageInput
                                                : albumInput;
                                            target.current?.click();
                                        }}
                                    >
                                        <Camera size={19} />
                                        <span className="mdac-fine">
                                            {t('选择护照照片', 'Choose passport photo')}
                                        </span>
                                        <span className="mdac-touch">
                                            {t('拍摄护照', 'Take a passport photo')}
                                        </span>
                                    </button>
                                    <div className="mdac-upload-options">
                                        <button
                                            type="button"
                                            className="mdac-album mdac-link type-label"
                                            disabled={busy}
                                            onClick={() => albumInput.current?.click()}
                                        >
                                            <Image size={16} />
                                            {t('从相册选择', 'Choose from photos')}
                                        </button>
                                        <button
                                            type="button"
                                            className="mdac-link type-label"
                                            disabled={busy}
                                            onClick={() =>
                                                document.getElementById(fieldId + '-name')?.focus()
                                            }
                                        >
                                            <PenLine size={16} />
                                            {t('手动填写', 'Enter manually')}
                                        </button>
                                    </div>
                                </div>
                                <figure className="mdac-photo-guide">
                                    <div className="mdac-passport-sheet" aria-hidden="true">
                                        <div className="mdac-passport-data">
                                            <UserRound size={28} strokeWidth={1.5} />
                                            <span />
                                        </div>
                                        <div className="mdac-passport-code type-meta">
                                            <span>{'P<XXX<<<<<<<<<<<<<<<<<<<<'}</span>
                                            <span>{'XXX00XXX00<<<<<<<<<<<<<<<'}</span>
                                        </div>
                                    </div>
                                    <figcaption className="type-label">
                                        {t('两行机读码', 'Machine-readable lines')}
                                        <small className="type-helper">
                                            {t('拍照时完整入镜', 'Keep both lines in frame')}
                                        </small>
                                    </figcaption>
                                </figure>
                            </section>
                            {feedback}
                            {draftSettings}
                            <section className="mdac-block">
                                <h2 className="type-section">
                                    {t('护照上的个人资料', 'Personal details on the passport')}
                                </h2>
                                <p className="type-helper">
                                    {t(
                                        '识别后逐项核对，也可直接填写。',
                                        'Check each recognized field, or enter the details yourself.',
                                    )}
                                </p>
                                {fields(personalFields, draft.travelers[traveler], true)}
                            </section>
                        </>
                    )}
                    {step === 1 && (
                        <>
                            {feedback}
                            <div className="mdac-trip">
                                <div>
                                    {groups.slice(0, 2).map(group => (
                                        <section className="mdac-block" key={group.items[0].key}>
                                            <h2 className="type-section">{group.title}</h2>
                                            {fields(
                                                flightLookup && group.items === travelFields
                                                    ? group.items.filter(field => field.key !== 'vesselNm')
                                                    : group.items,
                                                draft.shared,
                                                false,
                                            )}
                                            {flightLookup && group.items === travelFields && (
                                                <MdacFlightPicker
                                                    language={language}
                                                    service={flightLookup}
                                                    input={flightSearch}
                                                    onAirportChange={value => {
                                                        setArrivalAirport(value);
                                                        setSelectedFlight(null);
                                                    }}
                                                    selected={selectedFlight}
                                                    onSelect={value => {
                                                        setSelectedFlight(value);
                                                        if (validationIssue?.key === 'vesselNm')
                                                            setValidationIssue(undefined);
                                                        setMessage('');
                                                    }}
                                                    numberField={fields(
                                                        flightNumberFields,
                                                        draft.shared,
                                                        false,
                                                    )}
                                                />
                                            )}
                                        </section>
                                    ))}
                                </div>
                                <section
                                    className="mdac-block mdac-lodging"
                                    onInputCapture={rejectProfileAddress}
                                    onChangeCapture={rejectProfileAddress}
                                >
                                    <h2 className="type-section">{groups[2].title}</h2>
                                    {legacyAddress ? (
                                        <div className="mdac-actions">
                                            <p className="type-helper">
                                                {t(
                                                    '旧草稿只保存了一行住宿地址。',
                                                    'The old draft contains only one line of the accommodation address.',
                                                )}
                                            </p>
                                            <button
                                                type="button"
                                                className="mdac-link type-action"
                                                onClick={() =>
                                                    update(lodgingAddressFields[0], legacyAddress, false)
                                                }
                                            >
                                                {t('使用原草稿地址', 'Use original draft address')}
                                            </button>
                                        </div>
                                    ) : (
                                        restoredLodging && (
                                            <p className="type-helper">
                                                {t(
                                                    '住宿资料来自本机草稿。',
                                                    'Accommodation restored from your local draft.',
                                                )}
                                            </p>
                                        )
                                    )}
                                    {fields(lodgingFields.slice(0, 1), draft.shared, false)}
                                    {draft.shared.accommodationStay === HOTEL_STAY && (
                                        <div className="mdac-hotel-box">
                                            <div className="mdac-map" aria-hidden="true" />
                                            <MdacHotelPicker
                                                language={language}
                                                suggestedName={suggestedHotel?.name}
                                                onSuggest={canSuggestHotel ? setSuggestedHotel : undefined}
                                                onSelect={selectHotel}
                                            />
                                        </div>
                                    )}
                                    {fields(lodgingAddressFields, tripValues, false)}
                                </section>
                            </div>
                            {draftSettings}
                        </>
                    )}
                    {step === 2 && (
                        <>
                            {feedback}
                            <MdacReviewBoard
                                language={language}
                                travelers={draft.travelers}
                                traveler={traveler}
                                onTravelerChange={selectTraveler}
                                onEditTraveler={() => editStep(0, 'name')}
                                trip={tripValues}
                                reviewField={reviewField}
                                suggestedHotel={suggestedHotel}
                                hotelName={suggestedHotel?.name ?? selectedHotelName}
                                verifiedFlight={
                                    flightLookup && matchesScheduledArrival(selectedFlight, flightSearch)
                                        ? selectedFlight
                                        : null
                                }
                                onEditTrip={key => editStep(1, key)}
                            />
                            <section className="mdac-handoff mdac-review-handoff">
                                <div>
                                    <h2 className="type-section">
                                        {t('在移民局官网登记', 'Register with Malaysian Immigration')}
                                    </h2>
                                    <p className="type-helper">
                                        {t(
                                            '核对完成后由本站服务逐位提交到移民局登记页，并把官方回执取回给你。也可自行打开官网填写。',
                                            'After review, our service submits each traveler and returns the receipt. You can also fill it yourself.',
                                        )}
                                    </p>
                                    <label className="mdac-check type-label">
                                        <input
                                            type="checkbox"
                                            checked={confirmedTrip}
                                            onChange={event => {
                                                const checked = event.target.checked;
                                                setConfirmedTrip(checked);
                                                if (checked && suggestedHotel) {
                                                    selectHotel(suggestedHotel);
                                                }
                                            }}
                                        />
                                        {t(
                                            '我已核对实际离境日期和住宿地址。',
                                            'I have checked my actual departure date and accommodation address.',
                                        )}
                                    </label>
                                </div>
                                <a
                                    className="secondary-action type-action"
                                    href={OFFICIAL_URL}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                >
                                    {t('打开官方登记页手动填写', 'Open the official form')}
                                    <ArrowUpRight size={17} aria-hidden="true" />
                                </a>
                            </section>
                            <section className="mdac-block">
                                <MdacSubmitPanel
                                    language={language}
                                    service={submissionService}
                                    travelers={draft.travelers}
                                    shared={tripValues}
                                    scope={typeof window === 'undefined' ? 'mdac' : window.location.hostname}
                                    disabled={!confirmedTrip}
                                />
                            </section>
                            <details className="mdac-export-options">
                                <summary className="type-label">
                                    {t('电脑辅助填表', 'Desktop form-filling tools')}
                                </summary>
                                <p className="type-helper">
                                    {t(
                                        '在支持油猴扩展的电脑浏览器中安装脚本，导入资料文件后选中旅客，即可辅助填写官网表单。',
                                        'In a compatible desktop browser, install the userscript, import the file and select a traveler to fill the official form.',
                                    )}
                                </p>
                                <div className="mdac-actions">
                                    <a
                                        href="/mdac/mdac-autofill.user.js"
                                        className="secondary-action type-action"
                                    >
                                        {t('安装填表脚本', 'Install userscript')}
                                    </a>
                                    <button
                                        type="button"
                                        className="secondary-action type-action"
                                        disabled={!confirmedTrip}
                                        onClick={download}
                                    >
                                        {t('导出填表资料', 'Export details')}
                                    </button>
                                </div>
                            </details>
                            <footer className="mdac-review-footer">
                                {stepActions}
                                <div className="mdac-review-draft">
                                    <p className="type-helper">{storageStatus}</p>
                                    {draftSettingsButton}
                                </div>
                            </footer>
                        </>
                    )}
                    {step === 1 && stepActions}
                </form>
                {privacyOpen && (
                    <Sheet
                        title={t('隐私安全', 'Privacy and security')}
                        titleIcon={<ShieldCheck size={19} aria-hidden="true" />}
                        language={language}
                        showHandle
                        initialFocus="dialog"
                        className="mdac-privacy"
                        onClose={() => setPrivacyOpen(false)}
                    >
                        <div className="mdac-sheet-body">
                            <label className="mdac-setting type-label">
                                <span>{t('保留本机草稿', 'Keep a local draft')}</span>
                                <input
                                    type="checkbox"
                                    checked={remember}
                                    onChange={e => changeRetention(e.target.checked)}
                                />
                            </label>
                            <p className="type-helper">
                                {t(
                                    '在同一浏览器可接着填写。若使用共用设备，可在这里关闭。',
                                    'Continue in this browser next time. Turn this off on a shared device.',
                                )}
                            </p>
                            {storageFailed && (
                                <p className="mdac-message type-helper" role="status">
                                    {t(
                                        '浏览器无法更新存储，请检查本站存储权限。',
                                        'Could not update storage. Check this site’s storage permissions.',
                                    )}
                                </p>
                            )}
                            <h3 className="type-card">
                                {t('资料存放在哪里？', 'Where are my details kept?')}
                            </h3>
                            <p className="type-helper">
                                {t(
                                    '护照照片在本机识别。草稿仅保存在此浏览器；在官网提交时，资料由马来西亚移民局接收。',
                                    'Passport photos are read on this device. Drafts stay in this browser. Official submissions go to Malaysian Immigration.',
                                )}
                            </p>
                            <button className="mdac-clear type-action" type="button" onClick={clear}>
                                {t('清除本机资料', 'Clear local details')}
                            </button>
                        </div>
                    </Sheet>
                )}
            </SubpageBody>
        </main>
    );
}
