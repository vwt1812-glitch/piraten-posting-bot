// Die Werkstatt: alles, was Bot (Telegram/Matrix) und Web-Version gemeinsam brauchen – Aufträge anlegen,
// Spracherkennung, Gesichtssuche, Beitragstext, Bauen von Video und Sharepic, Postiz. Eine Warteschlange für
// alles, was ffmpeg oder Whisper braucht: Es läuft immer nur eins davon gleichzeitig (der Pi dankt).

import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { chatStandard } from "./config.mjs";
import { Auftraege } from "./auftraege.mjs";
import { logoNachId, farbschema } from "./ppicng.mjs";
import { sharepic, fotoMitLogo, eigenesBild } from "./grafik.mjs";
import { bildBand, positionUnterBild, tonUntersuchen, untersuche, tonFuerWhisper, rendern, renderArgs, vorschau, zielMasse, FORMATE, fotoFuerKi, ausfuehren, arbeitskopie, tonArbeitskopie, huellkurve } from "./video.mjs";
import { transkribiere } from "./whisper.mjs";
import { parseSrt, formatSrt, zuAss, volltext, wendeKorrekturenAn, alsListe, wendeBearbeitungAn } from "./untertitel.mjs";
import { ganzerClip, schnittCues, cuesZurueck, schnittDauer, imClip, tonAusSchnitt, tonspurPruefen, tonCues, cuesZurueckTon, versatzFinden } from "./schnitt.mjs";
import { captionVorschlag } from "./caption.mjs";
import { AUSSCHNITT_VERSION, hochkantAusschnitt } from "./hochkant-ausschnitt.mjs";
import { gesichtSuchen, lageFuer } from "./gesicht.mjs";
import { Postiz, STORY, AnfragenZaehler, passendeKanaele, passtZu, findeKunde, kanaeleVonKunde, zeichenLimit, zeichenZahl } from "./postiz.mjs";

export class Werkstatt {
  constructor({ config, ppicng }) {
    this.config = config;
    this.ppicng = ppicng;
    this.auftraege = new Auftraege(config.datenDir);
    this.zaehler = new AnfragenZaehler(path.join(config.datenDir, "postiz-anfragen.json"), config.postiz?.maxAnfragen ?? 0);
    this.postiz = config.postiz ? new Postiz({ ...config.postiz, zaehler: this.zaehler }) : null;
    this.schlange = Promise.resolve();
    this.wartend = 0;
    this.kanalCache = { zeit: 0, liste: [] };
    this.gesichtAktiv = Boolean(config.gesicht?.python && fs.existsSync(config.gesicht.python));
  }

  /** In die Warteschlange; `fn` läuft, wenn alles davor fertig ist. */
  arbeit(fn) {
    this.wartend++;
    const lauf = this.schlange.then(fn).finally(() => this.wartend--);
    this.schlange = lauf.catch(() => {});
    return lauf;
  }

  // ---------- Aufträge ----------

  /** Neuer Auftrag mit den Voreinstellungen des Chats/Raums (bzw. der Web-Nutzerin). */
  neu({ plattform, chat, art, von }) {
    const std = chatStandard(this.config, chat);
    const a = this.auftraege.neu(`${plattform}|${chat}`);
    return this.auftraege.aendern(a.id, {
      plattform, chat, art, von,
      status: "arbeitet",
      e: {
        design: std.design,
        logo: std.logo,
        logoStil: std.logoStil,
        logoPosition: std.logoPosition,
        logoBreite: std.logoBreite,
        format: std.format,
        anpassen: std.anpassen,
        untertitel: std.untertitel && Boolean(this.config.whisper),
        untertitelStil: std.untertitelStil,
        // „auto“: dorthin, wo die Untertitel das Gesicht nicht verdecken (nur mit OpenCV)
        untertitelLage: this.gesichtAktiv ? "auto" : "unten",
        bauchbinde: std.bauchbinde,
        bauchbindeAn: std.bauchbindeAn && Boolean(std.bauchbinde?.name),
        titelkarte: null,
        abspannAn: std.abspannAn,
        abspann: null,
        abspannText: std.abspannText,
        sharepicFormat: std.sharepicFormat,
        // Ton: Lautheit angleichen (für Social Media), Rauschminderung, Hintergrundmusik
        ton: { angleichen: std.tonAngleichen, rauschen: std.tonRauschen, musik: null },
        // Zusätzliche 9:16-Fassung für Instagram/TikTok (bei Videos, die nicht 9:16 sind) und Story
        hochkant: std.hochkant,
        story: std.story,
        claim: "",
        text: "",
        bild: null,
        bildStil: "geteilt",
      },
      absender: std.absender,
      hashtags: std.hashtags,
      kundeName: std.postizKunde,
    });
  }

  aendern(a, felder) {
    return this.auftraege.aendern(a.id, felder);
  }

  // ---------- Clips, Schnitt, Untertitel ----------
  // a.clips: [{id, name, datei, breite, hoehe, dauer, hatTon, gesichter, transkribiert, arbeitskopie}]
  // a.schnitt: [{clip, von, bis}] – siehe schnitt.mjs. Aufträge von früher (nur a.quelle) gelten als ein Clip.

  clips(a) {
    if (a.clips) return a.clips;
    return a.quelle ? [{ id: "c1", name: a.titel ?? "Video", ...a.quelle, gesichter: a.gesichter }] : [];
  }

  schnitt(a) {
    return a.schnitt ?? this.clips(a).map(ganzerClip);
  }

  clip(a, id) {
    const c = this.clips(a).find((x) => x.id === id);
    if (!c) throw new Error("Diesen Clip gibt es nicht.");
    return c;
  }

  /** Maße fürs Zielformat „original“: der erste Clip im Schnitt. */
  ersterClip(a) {
    const schnitt = this.schnitt(a);
    return this.clips(a).find((c) => c.id === schnitt[0]?.clip) ?? this.clips(a)[0];
  }

  #clipsSpeichern(a, clips, schnitt = this.schnitt(a)) {
    // Der erste Teil hat keinen Vorgänger, also keinen Übergang (z. B. nachdem ein Clip gelöscht wurde)
    if (schnitt[0]?.uebergang) {
      const { uebergang, ...erster } = schnitt[0];
      schnitt = [erster, ...schnitt.slice(1)];
    }
    const erster = clips.find((c) => c.id === schnitt[0]?.clip) ?? clips[0];
    this.aendern(a, { clips, schnitt, quelle: erster ? { datei: erster.datei, breite: erster.breite, hoehe: erster.hoehe, dauer: schnittDauer(schnitt), hatTon: clips.some((c) => c.hatTon) } : null });
  }

  /** Neuer Clip (Datei liegt schon im Auftragsordner); hängt ihn ganz ans Ende des Schnitts. */
  async clipHinzufuegen(a, datei, name = path.basename(datei)) {
    const info = await untersuche(datei);
    if (!(info.dauer > 0.2)) throw new Error("Das Video ist zu kurz oder lässt sich nicht lesen.");
    const clips = [...this.clips(a)];
    const bisher = clips.length ? this.schnitt(a) : [];
    const id = `c${clips.reduce((n, c) => Math.max(n, Number(c.id.slice(1)) || 0), 0) + 1}`;
    const clip = { id, name: String(name).slice(0, 80), datei, breite: info.breite, hoehe: info.hoehe, dauer: info.dauer, hatTon: info.hatTon };
    clips.push(clip);
    this.#clipsSpeichern(a, clips, [...bisher, ganzerClip(clip)]);
    return clip;
  }

  clipEntfernen(a, id) {
    const clips = this.clips(a).filter((c) => c.id !== id);
    if (!clips.length) throw new Error("Der letzte Clip bleibt – sonst den ganzen Beitrag verwerfen.");
    const schnitt = this.schnitt(a).filter((t) => t.clip !== id);
    this.#clipsSpeichern(a, clips, schnitt.length ? schnitt : clips.map(ganzerClip));
    if (a.tonspur) this.aendern(a, { tonspur: a.tonspur.filter((s) => s.quelle !== id) });
    // Synchron zu diesem Clip war, wer ihn als Bezug hatte
    if (a.tonclips?.length) this.aendern(a, { tonclips: a.tonclips.map((t) => ({ ...t, sync: (t.sync ?? []).filter((x) => x.clip !== id) })) });
    this.cuesSchreiben(a, this.cues(a).filter((c) => c.clip !== id));
  }

  schnittSetzen(a, schnitt) {
    this.#clipsSpeichern(a, this.clips(a), schnitt);
    this.aendern(a, { transkript: volltext(this.ausgabeCues(a)), geaendert: true });
  }

  // ---------- Tonspur und Tonaufnahmen ----------
  // a.tonspur: null (Ton am Bild) oder Abschnitte – siehe schnitt.mjs.
  // a.tonclips: [{id: "t1", name, datei, dauer, arbeitskopie: {ton, welle}, sync: [{clip, versatz, guete}], transkribiert}]

  tonclips(a) {
    return a.tonclips ?? [];
  }

  /** Alles, was Ton liefern kann: Clips mit Ton und Tonaufnahmen. */
  tonquellen(a) {
    return [
      ...this.clips(a).filter((c) => c.hatTon).map((c) => ({ id: c.id, dauer: c.dauer, datei: c.datei, art: "video", hatTon: true })),
      ...this.tonclips(a).map((t) => ({ id: t.id, dauer: t.dauer, datei: t.datei, art: "ton", hatTon: true })),
    ];
  }

  tonspur(a) {
    return a.tonspur ?? null;
  }

  /** Tonspur setzen (null = Ton wieder ans Bild koppeln). */
  tonspurSetzen(a, spur) {
    const geprueft = tonspurPruefen(spur, this.tonquellen(a), schnittDauer(this.schnitt(a)));
    this.aendern(a, { tonspur: geprueft, geaendert: true });
    this.aendern(a, { transkript: volltext(this.ausgabeCues(a)), hatUntertitel: this.ausgabeCues(a).length > 0 });
  }

  /**
   * Tonaufnahme (z. B. vom Ansteckmikrofon) dazunehmen. Ist sie zu Clips synchron, ersetzt sie gleich deren
   * Ton genau an den Schnitten (der Kamera-Ton bleibt stumm in der Spur, falls man ihn doch braucht);
   * sonst liegt sie ab Sekunde 0 unter dem Video. Gehört in die Warteschlange.
   * @returns {Promise<{tonclip:object, synchron:string[]}>}
   */
  async tonclipHinzufuegen(a, datei, name = path.basename(datei)) {
    const { dauer } = await tonUntersuchen(datei);
    if (!(dauer > 0.2)) throw new Error("Die Tonaufnahme ist zu kurz oder lässt sich nicht lesen.");
    const liste = this.tonclips(a);
    if (liste.length >= 10) throw new Error("Höchstens 10 Tonaufnahmen je Video.");
    const id = `t${liste.reduce((n, t) => Math.max(n, Number(t.id.slice(1)) || 0), 0) + 1}`;
    const ordner = path.join(a.ordner, "clips", id);
    await fsp.mkdir(ordner, { recursive: true });
    const tonclip = { id, name: String(name).slice(0, 80), datei, dauer, arbeitskopie: await tonArbeitskopie(datei, ordner), sync: await this.#synchronFinden(a, datei) };
    this.aendern(a, { tonclips: [...liste, tonclip] });
    this.aendern(a, { tonspur: this.#einsetzen(a, this.tonspur(a) ?? tonAusSchnitt(this.schnitt(a)), tonclip), geaendert: true });
    this.aendern(a, { transkript: volltext(this.ausgabeCues(a)), hatUntertitel: this.ausgabeCues(a).length > 0 });
    return { tonclip, synchron: tonclip.sync.map((x) => this.clip(a, x.clip).name) };
  }

  tonclipEntfernen(a, id) {
    const t = this.tonclips(a).find((x) => x.id === id);
    if (!t) throw new Error("Diese Tonaufnahme gibt es nicht.");
    this.aendern(a, { tonclips: this.tonclips(a).filter((x) => x.id !== id), geaendert: true });
    if (a.tonspur) {
      // Kamera-Ton, den die Aufnahme ersetzt hatte, wieder hörbar machen
      const synchron = new Set((t.sync ?? []).map((x) => x.clip));
      this.aendern(a, { tonspur: a.tonspur.filter((s) => s.quelle !== id).map((s) => (synchron.has(s.quelle) && s.stumm ? (({ stumm, ...rest }) => rest)(s) : s)) });
    }
    this.cuesSchreiben(a, this.cues(a).filter((c) => c.clip !== id));
    fsp.rm(path.join(a.ordner, "clips", id), { recursive: true, force: true }).catch(() => {});
    fsp.rm(t.datei, { force: true }).catch(() => {});
  }

  /** Erneut nach dem Versatz suchen und die Aufnahme an den Clips ausrichten. Gehört in die Warteschlange. */
  async tonclipAusrichten(a, id) {
    const t = this.tonclips(a).find((x) => x.id === id);
    if (!t) throw new Error("Diese Tonaufnahme gibt es nicht.");
    const sync = await this.#synchronFinden(a, t.datei);
    const neu = { ...t, sync };
    this.aendern(a, { tonclips: this.tonclips(a).map((x) => (x.id === id ? neu : x)) });
    const ohne = (this.tonspur(a) ?? tonAusSchnitt(this.schnitt(a))).filter((s) => s.quelle !== id);
    this.aendern(a, { tonspur: this.#einsetzen(a, ohne, neu), geaendert: true });
    return sync.map((x) => this.clip(a, x.clip).name);
  }

  async #synchronFinden(a, datei) {
    const lang = await huellkurve(datei, "ton");
    const sync = [];
    for (const clip of this.clips(a).filter((c) => c.hatTon)) {
      const treffer = versatzFinden(await huellkurve(clip.datei, "video", 900), lang);
      if (treffer) sync.push({ clip: clip.id, versatz: treffer.versatz, guete: treffer.guete });
    }
    return sync;
  }

  /** Tonaufnahme in die Spur legen: synchron statt des Kamera-Tons, sonst ab 0 dazu. */
  #einsetzen(a, spur, tonclip) {
    const versatz = new Map(tonclip.sync.map((x) => [x.clip, x.versatz]));
    if (!versatz.size) {
      const dauer = schnittDauer(this.schnitt(a));
      return [...spur, { quelle: tonclip.id, von: 0, bis: Math.min(tonclip.dauer, dauer), ab: 0 }];
    }
    const neu = [];
    for (const s of spur) {
      const d = versatz.get(s.quelle);
      const von = d === undefined ? -1 : s.von + d;
      const bis = d === undefined ? -1 : Math.min(tonclip.dauer, s.bis + d);
      if (von < 0 || bis - von < 0.1) {
        neu.push(s);
        continue;
      }
      neu.push({ ...s, stumm: true });
      const { stumm, ...rest } = s;
      neu.push({ ...rest, quelle: tonclip.id, von: Math.round(von * 1000) / 1000, bis: Math.round(bis * 1000) / 1000 });
    }
    return neu;
  }

  #clipAendern(a, id, felder) {
    this.#clipsSpeichern(a, this.clips(a).map((c) => (c.id === id ? { ...c, ...felder } : c)));
  }

  untertitelDatei(a) {
    return path.join(a.ordner, "untertitel.json");
  }

  /** Untertitel in Clip-Zeit: [{clip, start, end, text}] (ms). Frühere Aufträge hatten eine SRT. */
  cues(a) {
    try {
      return JSON.parse(fs.readFileSync(this.untertitelDatei(a), "utf8"));
    } catch {}
    try {
      return parseSrt(fs.readFileSync(path.join(a.ordner, "untertitel.srt"), "utf8")).map((c) => ({ clip: "c1", ...c }));
    } catch {
      return [];
    }
  }

  cuesSchreiben(a, cues) {
    fs.writeFileSync(this.untertitelDatei(a), JSON.stringify(cues));
    const aus = this.ausgabeCues(a, cues);
    this.aendern(a, { hatUntertitel: aus.length > 0, transkript: volltext(aus) });
  }

  /** Untertitel im fertigen Schnitt – bei gelöstem Ton folgen sie der Tonspur. */
  ausgabeCues(a, cues = this.cues(a)) {
    const spur = this.tonspur(a);
    return spur ? tonCues(cues, spur, this.tonclips(a)) : schnittCues(cues, this.schnitt(a));
  }

  /** SRT des fertigen Schnitts (zum Herunterladen, für Plattformen mit eigenen Untertiteln). */
  srtFuerAusgabe(a) {
    const datei = path.join(a.ordner, "untertitel.srt");
    fs.writeFileSync(datei, formatSrt(this.ausgabeCues(a)));
    return datei;
  }

  /** Hochgeladene SRT (Zeiten im fertigen Schnitt) übernehmen. @returns Anzahl */
  srtUebernehmen(a, text) {
    const spur = this.tonspur(a);
    const cues = spur ? cuesZurueckTon(parseSrt(text), spur) : cuesZurueck(parseSrt(text), this.schnitt(a));
    // Untertitel der herausgeschnittenen Stellen bleiben, falls man den Schnitt wieder ändert
    const sichtbar = new Set(this.ausgabeCues(a).map((c) => c.index));
    const bleiben = this.cues(a).filter((_, i) => !sichtbar.has(i));
    this.cuesSchreiben(a, [...bleiben, ...cues]);
    return cues.length;
  }

  korrigieren(a, korrekturen) {
    this.cuesSchreiben(a, wendeKorrekturenAn(this.cues(a), korrekturen));
  }

  /** Untertitel des fertigen Schnitts als nummerierte Liste (Teile für Chat-Nachrichten). */
  untertitelListe(a, maxLaenge) {
    return alsListe(this.ausgabeCues(a), maxLaenge);
  }

  /**
   * Bearbeitete Liste übernehmen (siehe wendeBearbeitungAn) und auf die Untertitel der Clips zurückrechnen.
   * Kommt ein Untertitel im Schnitt mehrmals vor (Clip zweimal verwendet), gilt die Änderung für beide; gelöscht
   * wird er erst, wenn alle Vorkommen gelöscht sind.
   */
  listeBearbeiten(a, text) {
    const aus = this.ausgabeCues(a);
    const b = wendeBearbeitungAn(aus, text);
    if (b.geaendert + b.geloescht + b.ersetzt === 0) return b;
    const quelle = this.cues(a);
    const bleiben = new Set(b.cues.map((c) => c.index));
    const neueTexte = new Map(b.cues.map((c) => [c.index, c.text]));
    const sichtbar = new Set(aus.map((c) => c.index));
    const cues = quelle.flatMap((c, i) => {
      if (!sichtbar.has(i)) return [c]; // herausgeschnitten: bleibt unverändert
      if (!bleiben.has(i)) return [];
      return [{ ...c, text: neueTexte.get(i) }];
    });
    this.cuesSchreiben(a, cues);
    return b;
  }

  /** Hintergrundmusik setzen (Datei liegt schon im Auftragsordner und ist geprüft). */
  async musikSetzen(a, datei, name) {
    const { dauer } = await tonUntersuchen(datei);
    const alt = a.e.ton?.musik;
    const ton = { ...(a.e.ton ?? {}), musik: { datei, name: String(name).slice(0, 80), dauer, lautstaerke: alt?.lautstaerke ?? 0.25, ducking: alt?.ducking ?? true, ab: 0 } };
    this.aendern(a, { e: { ...a.e, ton }, geaendert: true });
    if (alt?.datei && alt.datei !== datei) await fsp.rm(alt.datei, { force: true });
  }

  /** Video ist da: als ersten Clip annehmen. */
  async videoAnnehmen(a, datei, notizen = "", name) {
    await this.clipHinzufuegen(a, datei, name);
    this.aendern(a, { notizen });
  }

  // ---------- Analyse (je Clip, einmal) ----------

  async #untertitelFuerClip(a, clip, schritt) {
    if (!this.config.whisper || !clip.hatTon || clip.transkribiert) return;
    await schritt(`🎙️ Spracherkennung${this.clips(a).length > 1 ? ` (${clip.name})` : ""} …`);
    const wav = path.join(a.ordner, `ton-${clip.id}.wav`);
    await tonFuerWhisper(clip.datei, wav);
    const neu = await transkribiere(wav, this.config.whisper, this.config.glossar);
    await fsp.rm(wav, { force: true });
    this.cuesSchreiben(a, [...this.cues(a).filter((c) => c.clip !== clip.id), ...neu.map((c) => ({ clip: clip.id, ...c }))]);
    this.#clipAendern(a, clip.id, { transkribiert: true });
  }

  async untertitelErkennen(a, schritt = () => {}) {
    for (const clip of this.clips(a)) await this.#untertitelFuerClip(a, clip, schritt);
    // Tonaufnahmen, die zu keinem Clip synchron sind, brauchen eigene Untertitel – sofern sie benutzt werden
    const benutzt = new Set((this.tonspur(a) ?? []).map((s) => s.quelle));
    for (const t of this.tonclips(a)) {
      if (t.sync?.length || !benutzt.has(t.id) || t.transkribiert || !this.config.whisper) continue;
      await schritt(`🎙️ Spracherkennung (${t.name}) …`);
      const wav = path.join(a.ordner, `ton-${t.id}.wav`);
      await tonFuerWhisper(t.datei, wav, "ton");
      const neu = await transkribiere(wav, this.config.whisper, this.config.glossar);
      await fsp.rm(wav, { force: true });
      this.cuesSchreiben(a, [...this.cues(a).filter((c) => c.clip !== t.id), ...neu.map((c) => ({ clip: t.id, ...c }))]);
      this.aendern(a, { tonclips: this.tonclips(a).map((x) => (x.id === t.id ? { ...x, transkribiert: true } : x)) });
    }
  }

  /** Gesichter suchen (einmal je Clip); die Lage wird beim Bauen fürs Zielformat bestimmt. */
  async gesichterSuchen(a, schritt = () => {}) {
    if (!this.gesichtAktiv) return;
    for (const clip of this.clips(a)) {
      if (clip.gesichter !== undefined) continue;
      await schritt("🙂 Suche Gesichter, damit die Untertitel sie nicht verdecken …");
      this.#clipAendern(a, clip.id, { gesichter: await gesichtSuchen(clip.datei, this.config.gesicht) });
    }
  }

  /** Arbeitskopie (fürs Abspielen und Schneiden im Browser), Filmstreifen und Tonwelle je Clip. */
  async arbeitskopienErstellen(a, schritt = () => {}) {
    for (const clip of this.clips(a)) {
      if (clip.arbeitskopie && fs.existsSync(clip.arbeitskopie.video)) continue;
      await schritt(`🎞️ Bereite ${this.clips(a).length > 1 ? `„${clip.name}“` : "das Video"} zum Schneiden vor …`);
      const ordner = path.join(a.ordner, "clips", clip.id);
      await fsp.mkdir(ordner, { recursive: true });
      this.#clipAendern(a, clip.id, { arbeitskopie: await arbeitskopie(clip, ordner) });
    }
  }

  /** Spracherkennung und Gesichtssuche (im Browser auch Arbeitskopien); scheitert die Spracherkennung, geht es ohne Untertitel weiter. */
  async analysieren(a, schritt = () => {}, { arbeitskopien = false } = {}) {
    const warnungen = [];
    if (arbeitskopien) await this.arbeitskopienErstellen(a, schritt);
    if (a.e.untertitel) {
      try {
        await this.untertitelErkennen(a, schritt);
      } catch (e) {
        console.error(`Auftrag ${a.id}: Spracherkennung`, e);
        warnungen.push(`Spracherkennung fehlgeschlagen, das Video kommt ohne automatische Untertitel: ${e.message.slice(0, 400)}`);
        if (!this.cues(a).length) {
          a.e.untertitel = false;
          this.aendern(a, { e: a.e });
        }
      }
    }
    await this.gesichterSuchen(a, schritt);
    return warnungen;
  }

  async captionErzeugen(a, hinweis = "") {
    const material = { art: a.art, transkript: a.transkript ?? "", notizen: a.notizen ?? "", bisher: a.caption ?? "", bilder: [] };
    if (a.art === "sharepic") material.notizen = [a.e.claim, a.e.text, a.notizen].filter(Boolean).join("\n");
    if (this.config.caption.anbieter && a.art === "sharepic" && a.e.bild) {
      const ki = path.join(a.ordner, "ki.jpg");
      await fotoFuerKi(a.e.bild, ki);
      material.bilder.push(ki);
    }
    const o = { ...this.config.caption, absender: a.absender, hashtags: a.hashtags };
    const v = await captionVorschlag(material, o, hinweis);
    // Für Sharepics ohne KI: Claim und Erklärtext als Text, dazu die Hashtags
    let text = v.text;
    if (a.art === "sharepic" && v.quelle !== "ki") text = [a.e.claim, a.e.text, a.hashtags].filter(Boolean).join("\n\n");
    this.aendern(a, {
      caption: text,
      captions: {},
      captionHinweis: v.fehler ? `KI nicht erreichbar (${v.fehler}) – einfacher Vorschlag.` : "",
    });
  }

  // ---------- Bauen ----------

  #design(e) {
    const schema = farbschema(e.design);
    const logo = e.logo === "kein" ? null : logoNachId(this.ppicng, e.logo);
    if (e.logo !== "kein" && !logo) throw new Error(`Logo „${e.logo}“ gibt es in ppicng nicht.`);
    return { schema, logo };
  }

  /** Sharepic als PNG – für die Vorschau in der Web-Version auch mit anderen Einstellungen als gespeichert. */
  async sharepicPng(a, e = a.e) {
    const { schema, logo } = this.#design(e);
    const masse = FORMATE[e.sharepicFormat] ?? FORMATE["1:1"];
    const png = e.bild && e.bildStil === "logo"
      ? await fotoMitLogo({ ...masse, bild: e.bild, logo, schema, logoBreite: e.logoBreite, stil: e.logoStil, position: e.logoPosition })
      : await sharepic({ ...masse, schema, claim: e.claim, text: e.text, logo, bild: e.bild, bildPosition: e.bild ? (e.bildStil === "hintergrund" ? "hintergrund" : undefined) : undefined });
    return { png, masse };
  }

  /** Titelkarte oder Abspann eines Videos als PNG in dessen Zielformat. */
  async kartePng(a, art, e = a.e) {
    const { schema, logo } = this.#design(e);
    const masse = zielMasse(e.format, this.ersterClip(a));
    const k = art === "titelkarte" ? e.titelkarte : (e.abspann ?? { claim: e.abspannText });
    if (!k) return null;
    return k.bild ? eigenesBild({ ...masse, bild: k.bild, schema }) : sharepic({ ...masse, schema, claim: k.claim ?? "", text: k.text ?? "", logo });
  }

  /** Teile für ffmpeg: Datei und Maße des Clips je Teil. */
  #teile(a) {
    const clips = new Map(this.clips(a).map((c) => [c.id, c]));
    // Alles vom Teil mitnehmen: Lautstärke, stumm, Übergang
    return this.schnitt(a).map((t) => ({ ...t, datei: clips.get(t.clip).datei, quelle: clips.get(t.clip) }));
  }

  async #videoTeile(a, e, schritt = () => {}) {
    const teile = this.#teile(a);
    if (e.format !== "9:16" || e.anpassen !== "auto" || !this.gesichtAktiv) return teile;
    const erstellt = new Map();
    for (const { quelle: clip } of teile) {
      if (clip.breite <= clip.hoehe || erstellt.has(clip.id)) continue;
      let funde = clip.ausschnittFunde;
      if (clip.ausschnittVersion !== AUSSCHNITT_VERSION) {
        await schritt("🙂 Prüfe den 9:16-Ausschnitt …");
        funde = await gesichtSuchen(clip.datei, this.config.gesicht, true);
        this.#clipAendern(a, clip.id, { ausschnittFunde: funde, ausschnittVersion: AUSSCHNITT_VERSION });
      }
      erstellt.set(clip.id, { funde, ausschnitt: hochkantAusschnitt(clip, funde, { links: 0.05, rechts: 0.88 }) });
    }
    return teile.map((t) => {
      const info = erstellt.get(t.clip);
      const a = info?.ausschnitt;
      return a && (a.bereiche ?? [a]).some((b) => b.ab < t.bis && b.bis > t.von)
        ? { ...t, ausschnitt: a, ausschnittFunde: info.funde } : t;
    });
  }

  /** Untertitel als ASS für das Zielformat, samt Lage (automatisch nach Gesicht oder gewählt). */
  async #untertitel(a, e, schema, masse, ordner, teile) {
    const quellen = teile.map((t) => {
      const daten = t.ausschnittFunde ?? t.quelle.gesichter;
      const funde = daten && {
        bilder: daten.zeiten?.filter((zeit) => zeit >= t.von && zeit < t.bis).length ?? daten.bilder,
        gesichter: daten.gesichter.filter((g) => g.t >= t.von && g.t < t.bis),
      };
      return { funde, quelle: t.quelle, ausschnitt: t.ausschnitt };
    });
    let lage = lageFuer({ e, quellen, masse });
    // Querformat mit Rand auf 9:16: Untertitel direkt unter dem Bild – dort verdecken sie kein Gesicht.
    // Eine von Hand gewählte Lage (oben/Mitte) geht vor.
    const unterBild = ["auto", "unten"].includes(e.untertitelLage ?? "unten") ? positionUnterBild(bildBand(teile, masse, e.anpassen), masse) : null;
    if (unterBild) lage = { lage: "unter-bild", automatisch: true, hinweise: [] };
    const cues = e.untertitel ? this.ausgabeCues(a) : [];
    if (!cues.length) return { ass: null, lage };
    const ass = path.join(ordner, "untertitel.ass");
    const box = e.untertitelStil === "box";
    await fsp.writeFile(ass, zuAss(cues, {
      ...masse,
      schrift: "DejaRip",
      farbe: box ? schema.schrift : "#FFFFFF",
      rand: box ? schema.hintergrund : "#000000",
      stil: e.untertitelStil,
      position: unterBild ?? 0.33,
      positionQuer: unterBild ?? 0.08,
      lage: ["unten", "unter-bild"].includes(lage.lage) ? undefined : lage.lage,
      zeilen: 1,
    }));
    return { ass, lage };
  }

  // ---------- 9:16-Fassung und Story ----------
  // Ist das Video nicht 9:16, kann es zusätzlich eine 9:16-Fassung bekommen: für Instagram/TikTok
  // („hochkant“, die anderen Netzwerke bekommen das eigentliche Format) und/oder als Story.

  /** Ist das fertige Video ohnehin schon 9:16? */
  istHochkant(a, e = a.e) {
    const m = zielMasse(e.format, this.ersterClip(a));
    return Math.abs(m.hoehe / m.breite - 16 / 9) < 0.03;
  }

  /** Braucht der Beitrag eine eigene 9:16-Fassung? */
  brauchtZweitfassung(a, e = a.e) {
    if (a.art === "sharepic") return Boolean(e.story) && e.sharepicFormat !== "9:16";
    return Boolean(e.hochkant || e.story) && !this.istHochkant(a, e);
  }

  /** Ein Video rendern (Haupt- oder 9:16-Fassung) samt kleiner Vorschau. */
  async #videoRendern(a, e, { name, schritt, tonAnalysen }) {
    const { schema, logo } = this.#design(e);
    const ordner = name === "fertig" ? a.ordner : path.join(a.ordner, name);
    await fsp.mkdir(ordner, { recursive: true });
    const masse = zielMasse(e.format, this.ersterClip(a));
    const teile = await this.#videoTeile(a, e, schritt);
    const { ass, lage } = await this.#untertitel(a, e, schema, masse, ordner, teile);
    const ausgabe = path.join(a.ordner, `${name}.mp4`);
    await schritt(name === "fertig"
      ? `🎬 Baue das Video (${Math.round(schnittDauer(this.schnitt(a)))} s) …`
      : "📲 Baue die 9:16-Fassung für Instagram/TikTok …");
    const fertig = await rendern({
      teile, ausgabe, tonAnalysen, tonspur: this.tonspur(a), tonquellen: new Map(this.tonquellen(a).map((q) => [q.id, q])), e: { ...e, untertitelLage: lage.lage }, schema, logo, ass,
      fontsDir: path.dirname(this.ppicng.schriften.fett), zeiten: this.config.zeiten, video: this.config.video,
    });
    const klein = path.join(a.ordner, `vorschau${name === "fertig" ? "" : `-${name}`}.mp4`);
    await vorschau(ausgabe, klein);
    const info = await untersuche(ausgabe);
    return { ausgabe, klein, masse: fertig, dauer: info.dauer, lage };
  }

  /** Fertige Datei bauen (Video oder PNG) samt Vorschau – und, wenn gewünscht, die 9:16-Fassung. Gehört in die Warteschlange. */
  async bauen(a, schritt = () => {}) {
    const zurueck = { medium: null, hochkantMedium: null, hochkantDatei: null, hochkantVorschau: null };
    if (a.art === "sharepic") {
      const { png, masse } = await this.sharepicPng(a);
      const datei = path.join(a.ordner, "sharepic.png");
      await fsp.writeFile(datei, png);
      if (this.brauchtZweitfassung(a)) {
        // Story: dasselbe Sharepic im Format 9:16
        const story = path.join(a.ordner, "sharepic-916.png");
        await fsp.writeFile(story, (await this.sharepicPng(a, { ...a.e, sharepicFormat: "9:16" })).png);
        Object.assign(zurueck, { hochkantDatei: story, hochkantVorschau: story });
      }
      this.aendern(a, { ergebnis: datei, vorschauDatei: datei, masse, geaendert: false, status: "bereit", ...zurueck });
    } else {
      await schritt(`🎬 Baue das Video${this.wartend > 1 ? ` (in der Warteschlange: ${this.wartend - 1} vor dir)` : ""} …`);
      if (a.e.untertitel) await this.untertitelErkennen(a, schritt);
      const tonAnalysen = new Map();
      const haupt = await this.#videoRendern(a, a.e, { name: "fertig", schritt, tonAnalysen });
      if (this.brauchtZweitfassung(a)) {
        const anpassen = a.e.hochkantGanzesBild ? "rand" : "auto";
        const hoch = await this.#videoRendern(a, { ...a.e, format: "9:16", anpassen }, { name: "fertig-916", schritt, tonAnalysen });
        Object.assign(zurueck, { hochkantDatei: hoch.ausgabe, hochkantVorschau: hoch.klein, hochkantMasse: hoch.masse });
      }
      await schritt("📦 Fast fertig …");
      this.aendern(a, {
        ergebnis: haupt.ausgabe, vorschauDatei: haupt.klein, masse: haupt.masse, dauer: haupt.dauer, geaendert: false, status: "bereit",
        lage: haupt.lage.lage, lageAutomatisch: haupt.lage.automatisch, gesichtHinweise: haupt.lage.hinweise, ...zurueck,
      });
    }
    if (this.config.ausgabeOrdner) {
      await fsp.mkdir(this.config.ausgabeOrdner, { recursive: true });
      const name = `${new Date().toISOString().slice(0, 10)}-${a.id}${path.extname(a.ergebnis)}`;
      await fsp.copyFile(a.ergebnis, path.join(this.config.ausgabeOrdner, name));
    }
  }

  /**
   * Ein Standbild des fertigen Videos mit den Einstellungen `e` (ohne Titelkarte und Abspann) – an der Stelle
   * `zeit` des Schnitts oder dort, wo die Bauchbinde ganz zu sehen ist. Gehört in die Warteschlange.
   */
  async standbild(a, e = a.e, zeit = null) {
    const { schema, logo } = this.#design(e);
    const ordner = path.join(a.ordner, "standbild");
    await fsp.mkdir(ordner, { recursive: true });
    const masse = zielMasse(e.format, this.ersterClip(a));
    const teile = await this.#videoTeile(a, e);
    const { ass, lage } = await this.#untertitel(a, e, schema, masse, ordner, teile);
    const dauer = schnittDauer(this.schnitt(a));
    const sekunde = Math.min(Math.max(0, dauer - 0.1), Math.max(0, zeit ?? this.config.zeiten.bauchbindeStart + 1.2));
    // Nur die Teile bis zur gewünschten Stelle dekodieren
    const ort = imClip(this.schnitt(a), sekunde);
    const bis = teile.slice(0, (ort?.index ?? 0) + 1);
    const ausgabe = path.join(ordner, "standbild.jpg");
    const { args } = await renderArgs({
      teile: bis, ausgabe, e: { ...e, titelkarte: null, abspannAn: false, untertitelLage: lage.lage },
      schema, logo, ass, fontsDir: path.dirname(this.ppicng.schriften.fett), zeiten: this.config.zeiten, video: this.config.video,
      standbild: sekunde,
    });
    await ausfuehren("ffmpeg", args, { cwd: ordner });
    return { datei: ausgabe, lage };
  }

  // ---------- Postiz ----------

  async alleKanaele() {
    if (!this.postiz) return [];
    if (Date.now() - this.kanalCache.zeit > 5 * 60e3) this.kanalCache = { zeit: Date.now(), liste: await this.postiz.kanaele() };
    return this.kanalCache.liste;
  }

  /** Kanäle des gewählten Kunden, die zur Art des Beitrags passen. */
  async kanaeleFuer(a) {
    return passendeKanaele(kanaeleVonKunde(await this.alleKanaele(), a.kunde), a.art === "video" ? "video" : "foto");
  }

  async standardKanaele(a) {
    const moeglich = await this.kanaeleFuer(a);
    const liste = this.config.postiz.kanaele;
    const vorgabe = liste.length ? moeglich.filter((c) => liste.some((e) => passtZu(c, e))) : moeglich;
    return (vorgabe.length ? vorgabe : moeglich).map((c) => c.id);
  }

  async kanaeleVorwaehlen(a) {
    if (!this.postiz || a.kanaele) return;
    try {
      const kunde = a.kundeName ? findeKunde(await this.alleKanaele(), a.kundeName) : null;
      this.aendern(a, { kunde: kunde?.id ?? null });
      this.aendern(a, { kanaele: await this.standardKanaele(a) });
    } catch (e) {
      this.aendern(a, { kanaele: [], captionHinweis: `Postiz nicht erreichbar: ${e.message}` });
    }
  }

  /** Zu lange Texte je Kanal; null, wenn alles passt. */
  zuLang(a, kanaele) {
    const eigene = this.postiz.eigeneEinstellungen();
    const probleme = [];
    for (const c of kanaele) {
      const max = zeichenLimit(c, eigene);
      const n = zeichenZahl(a.captions?.[c.id] ?? a.caption, c.identifier);
      if (max && n > max) probleme.push({ c, n, max });
    }
    return probleme.length ? probleme : null;
  }

  /**
   * Hochladen und posten bzw. planen. Wirft bei Fehlern; vorher prüfen: zuLang(), wiederFrei().
   * @returns {Promise<{kanaele:object[]}>}
   */
  async posten(a, zeit) {
    const kanaele = (await this.alleKanaele()).filter((c) => a.kanaele.includes(c.id));
    if (!kanaele.length) throw new Error("Keine Kanäle gewählt.");
    const netze = this.config.hochkant.netze;
    const medium = a.medium ?? (await this.postiz.hochladen(a.ergebnis));
    this.aendern(a, { medium });
    const story = Boolean(a.e.story) && kanaele.some((k) => STORY[k.identifier]);
    const hochkant = a.art === "video" && Boolean(a.e.hochkant) && kanaele.some((k) => netze.includes(k.identifier));
    // Eigene 9:16-Fassung nur hochladen, wenn es sie gibt und Story oder Hochformat-Netzwerke sie brauchen
    let fassung = null;
    if (a.hochkantDatei && (story || hochkant)) {
      fassung = a.hochkantMedium ?? (await this.postiz.hochladen(a.hochkantDatei));
      this.aendern(a, { hochkantMedium: fassung });
    }
    const ergebnis = await this.postiz.beitrag({
      typ: zeit ? "schedule" : "now", zeit: zeit ?? new Date(), caption: a.caption, captions: a.captions ?? {}, medien: [medium], kanaele,
      story, storyMedium: story ? fassung : null, hochkantMedium: hochkant ? fassung : null, hochkantNetze: netze,
    });
    this.aendern(a, { status: zeit ? "geplant" : "gepostet", postiz: ergebnis, plan: zeit ? { zeit: zeit.toISOString() } : null });
    return { kanaele };
  }

  /** null, wenn Postiz jetzt genug Anfragen frei hat, sonst ab wann (Infinity: nie). */
  wiederFrei(a) {
    const kanaele = this.kanalCache.liste.filter((c) => a.kanaele?.includes(c.id));
    return this.zaehler.wiederFrei(Postiz.bedarf({
      medien: 1, hochgeladen: Boolean(a.medium), story: Boolean(a.e.story), kanaele,
      storyUpload: Boolean(a.hochkantDatei && !a.hochkantMedium), hochkant: a.art === "video" && Boolean(a.e.hochkant), hochkantNetze: this.config.hochkant.netze,
    }));
  }
}
