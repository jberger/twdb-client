// src/client.ts
import UserAgent, { type NodeResponse } from '@mojojs/user-agent';
import { CookieJar, type SerializedCookieJar } from 'tough-cookie';
import { AuthError, HttpError, ParseError, TwdbValidationError } from './errors.js';
import { parseBrandOptions, parseModelOptions, parseCreateModelNames, parseCreateResult, parseCanonicalUrl, parsePhotoList, parsePhotoIds, parseLinks, parseHunterCsv, parseMachineForm, parseHunterId } from './parse.js';
import { isValidTwdbYear } from './validate.js';
import { resizeForGallery, resizeForTypeSample } from './resize.js';
import type { Brand, Model, MachineDetails, MachineInput, MachineRef, ResizedImage, PhotoRef, AddPhotoOptions, UpdatePhotoOptions, ImageSource, WebLink, RemoteMachine } from './types.js';

type MojoDOM = Awaited<ReturnType<NodeResponse['html']>>;

export interface TwdbClientOptions {
  baseUrl?: string;
  userAgent?: string;
  /** Minimum ms between requests (politeness). Default 1000. */
  minRequestIntervalMs?: number;
  /** passed to @mojojs/user-agent; null disables keep-alive -- use in tests for speed */
  keepAlive?: number | null;
  /** Backoff between transient-5xx GET retries, ms. Default 250. */
  retryBackoffMs?: number;
}

export interface SerializedSession {
  cookies: SerializedCookieJar;
}

/** Internal shape of httpTransport at runtime (UndiciTransport). */
interface UndiciTransportLike {
  cookieJar: CookieJar | null;
}

const DEFAULT_UA = 'twdb-client/0.2 (+github:jberger/twdb-client)';
const DEFAULT_BASE_URL = 'https://typewriterdatabase.com';

export class TwdbClient {
  #ua: UserAgent;
  #minInterval: number;
  #retryBackoffMs: number;
  #lastRequestAt = 0;
  #queue: Promise<unknown> = Promise.resolve();
  #brands?: Brand[];
  #hunterId: string | null = null;

  constructor(opts: TwdbClientOptions = {}) {
    const baseUrl = opts.baseUrl ?? DEFAULT_BASE_URL;
    const { protocol, hostname } = new URL(baseUrl);
    const localish = hostname === 'localhost' || hostname === '127.0.0.1';
    if (protocol !== 'https:' && !localish) {
      throw new Error(
        `twdb-client: baseUrl must be https (got ${baseUrl}) — credentials are posted, so plaintext http is refused`,
      );
    }
    this.#ua = new UserAgent({
      baseURL: baseUrl,
      name: opts.userAgent ?? DEFAULT_UA,
      maxRedirects: 5,
      keepAlive: opts.keepAlive,
    });
    this.#minInterval = opts.minRequestIntervalMs ?? 1000;
    this.#retryBackoffMs = opts.retryBackoffMs ?? 250;
  }

  /** Serialize requests and enforce the minimum interval between them. */
  #send<T>(fn: () => Promise<T>): Promise<T> {
    const run = async (): Promise<T> => {
      const wait = this.#lastRequestAt + this.#minInterval - Date.now();
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      this.#lastRequestAt = Date.now();
      return fn();
    };
    const result = this.#queue.then(run, run);
    this.#queue = result.then(() => undefined, () => undefined);
    return result;
  }

  /** GET with a bounded retry on transient 5xx (3 attempts). Mutations are NOT retried. */
  async #get(path: string) {
    const maxAttempts = 3;
    for (let attempt = 1; ; attempt++) {
      const res = await this.#send(() => this.#ua.get(path));
      if (res.statusCode < 500 || attempt >= maxAttempts) return res;
      if (this.#retryBackoffMs > 0) await new Promise((r) => setTimeout(r, this.#retryBackoffMs * attempt));
    }
  }

  /** POST multipart/form-data: text fields + file parts (image bytes wrapped as Blobs, since the
   *  user-agent's formData `content` is string|Blob, not Buffer). Routed through #send for pacing. */
  #postMultipart(
    path: string,
    data: { fields: Record<string, string>; files?: Record<string, ResizedImage> },
  ) {
    const formData: Record<string, string | { content: Blob; filename: string }> = { ...data.fields };
    for (const [key, f] of Object.entries(data.files ?? {})) {
      // Fresh Uint8Array so the Blob part is ArrayBuffer-backed (Buffer's backing is ArrayBufferLike).
      formData[key] = {
        content: new Blob([new Uint8Array(f.content)], { type: f.contentType }),
        filename: f.filename,
      };
    }
    return this.#write(() => this.#ua.post(path, { formData }));
  }

  /** Send a write (a POST, or one of TWDB's delete GETs) and return the reply's DOM. TWDB answers a
   *  write made without a session with its login page, so that page means the session expired.
   *  Throwing here stops a caller from reading anything off that page as a result. */
  async #write(request: () => ReturnType<UserAgent['get']>): Promise<MojoDOM> {
    const dom = await (await this.#send(request)).html();
    if (dom.at('input[name="passwd"]')) throw new AuthError('TWDB session expired: log in again');
    return dom;
  }

  /** Access the underlying undici transport's cookie jar. */
  #transport(): UndiciTransportLike {
    return this.#ua.httpTransport as unknown as UndiciTransportLike;
  }

  /**
   * Authenticate. Posts the TWDB login form and follows the redirect. Success is
   * detected by the absence of the login form in the resulting page (a re-rendered
   * login form == failure). NOTE: refine this marker against the real login.php
   * response during the slice-1 recon pass.
   */
  async login(username: string, password: string): Promise<void> {
    const res = await this.#send(() =>
      this.#ua.post('/login.php', { form: { username, passwd: password, commit: 'Sign In' } }),
    );
    const dom = await res.html();
    if (dom.at('input[name="passwd"]')) {
      throw new AuthError('TWDB login failed (check username/password)');
    }
  }

  /** GET `path` and return its parsed HTML DOM (@mojojs/dom). Throws HttpError on non-2xx. */
  async fetchHtml(path: string): Promise<MojoDOM> {
    const res = await this.#get(path);
    if (!res.isSuccess) {
      throw new HttpError(`GET ${path} -> ${res.statusCode}`, res.statusCode);
    }
    return res.html();
  }

  /** GET `path` and return the raw response body text. Throws HttpError on non-2xx. */
  async fetchText(path: string): Promise<string> {
    const res = await this.#get(path);
    if (!res.isSuccess) {
      throw new HttpError(`GET ${path} -> ${res.statusCode}`, res.statusCode);
    }
    return res.text();
  }

  /** All TWDB brands (scraped from the create form's cat_id <select>), cached per client. */
  async listBrands(): Promise<Brand[]> {
    if (!this.#brands) await this.#loadCreateForm();
    return this.#brands ?? [];
  }

  /** The create form gives the brand list and, when logged in, the user's hunter id. */
  async #loadCreateForm(): Promise<void> {
    const dom = await this.fetchHtml('/typewriter_edit.php?id=0');
    this.#brands = parseBrandOptions(dom);
    this.#hunterId = parseHunterId(dom);
  }

  /** The logged-in user's hunter id. Throws AuthError when not logged in. */
  async myHunterId(): Promise<string> {
    if (!this.#hunterId) await this.#loadCreateForm(); // also after a logged-out brand load
    if (!this.#hunterId) throw new AuthError('Not logged in to TWDB');
    return this.#hunterId;
  }

  /** Whether a gallery is one of the logged-in user's own, by their public machine list. */
  async isMyMachine(galleryId: string): Promise<boolean> {
    const machines = await this.listMyMachines(await this.myHunterId());
    return machines.some((m) => m.id === galleryId);
  }

  /** Resolve a brand name to its TWDB record (case-insensitive), or null. */
  async resolveBrand(name: string): Promise<Brand | null> {
    const n = name.trim().toLowerCase();
    return (await this.listBrands()).find((b) => b.name.toLowerCase() === n) ?? null;
  }

  /** Models for a brand (from mfr.<catId>.model_list). Option value is an opaque composite id used
   *  by the public model browser — NOT the create form's `models` value (see #createModelNames). */
  async listModels(brandId: string): Promise<Model[]> {
    return parseModelOptions(await this.fetchHtml(`/mfr.${brandId}.model_list`));
  }

  /** Model names the create form's `models` <select> accepts (bare names from
   *  mfr.<catId>.models_list). These — NOT the model_list composite ids — are valid `models` values. */
  async listCreateModels(brandId: string): Promise<string[]> {
    return parseCreateModelNames(await this.fetchHtml(`/mfr.${brandId}.models_list`));
  }

  /** Create a new machine gallery (id=0). Resolves brand/model, resizes images, submits the form. */
  createMachine(input: MachineInput): Promise<MachineRef> {
    return this.#submitMachine('0', input);
  }

  /** Update an existing machine gallery (id=N). Caller passes a full MachineInput. */
  updateMachine(id: string, input: MachineInput): Promise<MachineRef> {
    return this.#submitMachine(id, input);
  }

  async #submitMachine(id: string, input: MachineInput): Promise<MachineRef> {
    if (!isValidTwdbYear(input.year)) {
      throw new TwdbValidationError(
        `Invalid TWDB year "${input.year}" — use a 4-digit year or trailing x (e.g. 1928 or 197x)`,
      );
    }
    const brand = typeof input.brand === 'string' ? await this.resolveBrand(input.brand) : input.brand;
    if (!brand) throw new TwdbValidationError(`Unknown brand: ${String(input.brand)}`);

    const fields: Record<string, string> = {
      site_id: '1',
      gallery_active: '1',
      id,
      collection: input.collection,
      cat_id: brand.id,
      gallery_name: input.year.replace(/x/g, 'X'), // TWDB's convention is uppercase X ("192X")
      serial_no: input.serialNo,
      gallery_desc: input.description,
      photo_wm: input.watermark === false ? '0' : '1',
      submit: '1',
    };

    // Model: the create form's `models` <select> (from models_list) is only a UI picker — its onchange
    // JS copies the chosen name into the `model` TEXT field, which is the required field the server
    // actually reads. So the model name MUST go in `model` (always); `models` mirrors the picker (the
    // matched bare name, or '' for a new model not in the list). Use the canonical models_list spelling
    // when matched, else the caller's name (a new model).
    const modelName = typeof input.model === 'string' ? input.model : input.model.name;
    const knownModels = await this.listCreateModels(brand.id);
    const matchedModel = knownModels.find((n) => n.toLowerCase() === modelName.toLowerCase());
    fields.models = matchedModel ?? '';
    fields.model = matchedModel ?? modelName;

    const files: Record<string, ResizedImage> = {};
    if (input.coverImage) files.photo = await resizeForGallery(input.coverImage);
    if (input.typeSampleImage) files.typesample = await resizeForTypeSample(input.typeSampleImage);

    const dom = await this.#postMultipart('/typewriter_edit.php', { fields, files });
    const ref = parseCreateResult(dom);
    if (!ref) {
      // No real gallery id in the response → TWDB rejected the form. Surface its error message
      // (e.g. "Required fields were not filled out.") instead of fabricating a success.
      const msg = dom.at('.alert-danger')?.text().replace(/\s+/g, ' ').trim();
      throw new TwdbValidationError(
        msg ? `TWDB rejected the gallery: ${msg}` : 'TWDB did not return a gallery id (the form was likely rejected)',
      );
    }
    if (id !== '0' && ref.id !== id) {
      throw new TwdbValidationError(`TWDB replied about gallery ${ref.id}, not gallery ${id}`);
    }
    // On create, the response only links the bare `see.<id>` form. Upgrade to the canonical public URL
    // (`<slug>.<id>.typewriter`) from the gallery page's <link rel="canonical">. Best-effort: keep the
    // see-url if the fetch/parse fails.
    if (id === '0') {
      try {
        const canonical = parseCanonicalUrl(await this.fetchHtml(`/see.${ref.id}.typewriter`));
        if (canonical) return { id: ref.id, url: canonical };
      } catch {
        /* keep ref.url */
      }
    }
    return ref;
  }

  /** A gallery's current values (brand, model, year, serial, collection, description). */
  async getMachine(galleryId: string): Promise<MachineDetails> {
    const details = parseMachineForm(await this.fetchHtml(`/typewriter_editor.php?id=${galleryId}`));
    if (!details) throw new ParseError(`No edit form for gallery ${galleryId} (not logged in, or not your gallery?)`);
    return details;
  }

  /** List a gallery's external links. */
  async listLinks(galleryId: string): Promise<WebLink[]> {
    return parseLinks(await this.fetchHtml(`/typewriter_editor_links.php?gallery_id=${galleryId}`));
  }

  #addLink(galleryId: string, name: string, url: string) {
    return this.#write(() =>
      this.#ua.post('/create.weblink', {
        form: { sub_app: 'typewriter', sub_id: galleryId, link_name: name, link_url: url, submit: '1' },
      }),
    );
  }

  #deleteLink(linkId: string) {
    return this.#write(() => this.#ua.get(`/delete.weblink?id=${linkId}`));
  }

  /** Reconcile a gallery's links to exactly `links` (matched by URL): add missing, delete extras,
   *  leave matches untouched. Idempotent. */
  async setLinks(galleryId: string, links: { name: string; url: string }[]): Promise<void> {
    const norm = (u: string) => u.trim();
    const current = await this.listLinks(galleryId);
    const currentUrls = new Set(current.map((l) => norm(l.url)));
    const desiredUrls = new Set(links.map((l) => norm(l.url)));
    for (const l of links) {
      if (!currentUrls.has(norm(l.url))) await this.#addLink(galleryId, l.name, l.url);
    }
    for (const c of current) {
      if (!desiredUrls.has(norm(c.url))) await this.#deleteLink(c.id);
    }
  }

  /** List a gallery's photos (ids + stored image URLs). */
  async listMachinePhotos(galleryId: string): Promise<PhotoRef[]> {
    return parsePhotoList(await this.fetchHtml(`/typewriter_editor_photos.php?gallery_id=${galleryId}`));
  }

  /** Add a photo to a gallery. Resizes, uploads, and returns the new TWDB photo id. */
  async addPhoto(
    galleryId: string,
    image: ImageSource,
    opts: AddPhotoOptions = {},
  ): Promise<{ photoId: string }> {
    const fields: Record<string, string> = {
      site_id: '1',
      gallery_id: galleryId,
      photo_desc: opts.description ?? '',
      photo_wm: opts.watermark === false ? '0' : '1',
      photo_active: opts.publish === false ? '0' : '1',
      submit: '1',
    };
    const files = { photo: await resizeForGallery(image) };
    const ids = parsePhotoIds(await this.#postMultipart('/typewriter_photo_create.php', { fields, files }));
    if (ids.length === 0) {
      throw new TwdbValidationError('TWDB did not return a photo id (the upload was likely rejected)');
    }
    // gp_id is a global autoincrement → the just-added photo is the numerically largest.
    const photoId = ids.reduce((a, b) => (Number(b) > Number(a) ? b : a));
    return { photoId };
  }

  /** Delete a photo from a gallery (TWDB's delete is a GET). */
  async deletePhoto(galleryId: string, photoId: string): Promise<void> {
    await this.#write(() => this.#ua.get(`/typewriter_photo_delete.php?id=${galleryId}&gp_id=${photoId}`));
  }

  /** Edit a photo's description / flags, optionally replacing its image. See UpdatePhotoOptions. */
  async updatePhoto(galleryId: string, photoId: string, opts: UpdatePhotoOptions = {}): Promise<void> {
    const fields: Record<string, string> = {
      site_id: '1',
      gp_id: photoId,
      gallery_id: galleryId,
      photo_desc: opts.description ?? '',
      photo_wm: opts.watermark === false ? '0' : '1',
      photo_active: opts.publish === false ? '0' : '1',
      submit: '1',
    };
    const files = opts.image ? { photo: await resizeForGallery(opts.image) } : undefined;
    await this.#postMultipart('/typewriter_photo_edit.php', { fields, files });
  }

  /** Set the display order of a gallery's photos. `orderedPhotoIds` are gp_ids in the desired order
   *  (mirrors the dragsort UI, which POSTs repeated `ids[]` to the ordering-ajax endpoint). */
  async reorderPhotos(galleryId: string, orderedPhotoIds: string[]): Promise<void> {
    if (orderedPhotoIds.length === 0) return;
    // Build URLSearchParams so the array sends as repeated `ids[]=` keys; mojo copies it verbatim
    // (a plain object would collapse the array to `ids[]=a,b`).
    const form = new URLSearchParams();
    for (const id of orderedPhotoIds) form.append('ids[]', id);
    await this.#write(() =>
      this.#ua.post(`/typewriter_editor_photos_ordering_ajax.php?gallery_id=${galleryId}`, {
        form: form as unknown as Record<string, string>,
      }),
    );
  }

  /** All of a hunter's machines from the public export (no login required). */
  async listMyMachines(hunterId: string): Promise<RemoteMachine[]> {
    return parseHunterCsv(
      await this.fetchText(`/typewriter_list_ajax.php?hunter_search=${hunterId}&output=csv`),
    );
  }

  /** Find a hunter's machine by manufacturer + model (+ serial if given), case-insensitive. */
  async findMachine(
    hunterId: string,
    criteria: { manufacturer: string; model: string; serial?: string },
  ): Promise<RemoteMachine | null> {
    const norm = (s: string) => s.trim().toLowerCase();
    // Serials are written inconsistently with spaces/dashes ("NM-89031", "NM 89031", "nm89031"),
    // so strip those too when matching — but NOT for model (spaces are meaningful: "Portable 2").
    const normSerial = (s: string) => s.toLowerCase().replace(/[\s-]/g, '');
    const machines = await this.listMyMachines(hunterId);
    return (
      machines.find(
        (m) =>
          norm(m.manufacturer) === norm(criteria.manufacturer) &&
          norm(m.model) === norm(criteria.model) &&
          (criteria.serial === undefined || normSerial(m.serial) === normSerial(criteria.serial)),
      ) ?? null
    );
  }

  /** Export the live cookie jar so a caller can persist the session (no password). */
  exportSession(): SerializedSession {
    const jar = this.#transport().cookieJar;
    if (!jar) throw new Error('Cookie jar not available');
    // serializeSync() is typed as returning `undefined` but never does in practice
    return { cookies: jar.serializeSync()! };
  }

  /** Rebuild a client from a previously exported session. */
  static fromSession(session: SerializedSession, opts: TwdbClientOptions = {}): TwdbClient {
    const client = new TwdbClient(opts);
    (client.#transport()).cookieJar = CookieJar.deserializeSync(session.cookies);
    return client;
  }
}
