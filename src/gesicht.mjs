// Gesicht im Video finden (src/gesicht.py, OpenCV lokal) und die Untertitel so legen, dass sie es nicht
// verdecken. Ohne OpenCV bleibt alles beim Standard. Übernommen aus vwt1812-glitch/stadtrat-social-bot;
// neu ist die Umrechnung aufs Zielformat (das Video kann hier mit Rand oder zugeschnitten auf 9:16 kommen).

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gesichterImAusschnitt } from "./hochkant-ausschnitt.mjs";
import { ausfuehren } from "./video.mjs";
import { UNTERTITEL_LAGEN, untertitelGroesse } from "./untertitel.mjs";

const SKRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "gesicht.py");

/** Reihenfolge, in der die Lagen probiert werden: der Standard zuerst. */
export const LAGE_REIHENFOLGE = ["unten", "oben", "mitte"];

/** Untertitel stehen hochkant standardmäßig 33 % über dem unteren Rand (über Name und Caption der Apps). */
export const POSITION_HOCHKANT = 0.33;

/**
 * @param {string} video
 * @param {{python: string}} o Python mit OpenCV (siehe GESICHT_PYTHON)
 * @returns {Promise<{bilder:number, gesichter:{t:number,x:number,y:number,w:number,h:number}[]}|null>}
 *   null, wenn OpenCV fehlt oder etwas schiefgeht – die Gesichtssuche ist nur eine Hilfe
 */
export async function gesichtSuchen(video, { python }, ausschnitt = false) {
  if (!python || !fs.existsSync(python)) return null;
  try {
    return JSON.parse(await ausfuehren(python, [SKRIPT, video, ...(ausschnitt ? ["24", "--alle", "--dicht"] : [])]));
  } catch (e) {
    console.error("Gesichtssuche:", e.message);
    return null;
  }
}

/**
 * Gesichtsfeld (Anteile des Originalbilds) auf die Zielfläche umrechnen – so, wie flaecheFilter das
 * Video hineinsetzt: „rand“ = ganz sichtbar und mittig, „zuschneiden“ = füllend, mittig beschnitten.
 */
export function aufZielflaeche(g, quelle, ziel, anpassen = "rand") {
  if (Math.abs(quelle.breite / quelle.hoehe - ziel.breite / ziel.hoehe) < 0.01) return g;
  const wahl = anpassen === "zuschneiden" ? Math.max : Math.min;
  const skala = wahl(ziel.breite / quelle.breite, ziel.hoehe / quelle.hoehe);
  const w = quelle.breite * skala;
  const h = quelle.hoehe * skala;
  const ox = (ziel.breite - w) / 2;
  const oy = (ziel.hoehe - h) / 2;
  return { ...g, x: (ox + g.x * w) / ziel.breite, y: (oy + g.y * h) / ziel.hoehe, w: (g.w * w) / ziel.breite, h: (g.h * h) / ziel.hoehe };
}

/** Bereich der Untertitel (Anteile der Höhe, oben/unten) für eine Lage. */
export function untertitelBereich(lage, { masse, layout }) {
  const position = UNTERTITEL_LAGEN[lage]?.hochkant ?? layout.position;
  const zeilen = layout.zeilen === 1 ? 1 : 2;
  const hoehe = (untertitelGroesse(masse) * 1.3 * zeilen) / masse.hoehe;
  return { oben: 1 - position - hoehe, unten: 1 - position };
}

/**
 * Wählt die Lage der Untertitel, in der sie das Gesicht am wenigsten verdecken – bevorzugt „unten“.
 * Das Gesichtsfeld von OpenCV reicht etwa von den Augenbrauen bis unters Kinn; oben kommt etwas
 * Stirn dazu, unten etwas Kinn.
 * @param {object} o
 * @param {{breite:number,hoehe:number}} o.masse Zielfläche (die Gesichter schon darauf umgerechnet)
 * @param {{position:number, zeilen:number, logo:boolean}} o.layout logo: Logo steht oben
 * @returns {{lage: "unten"|"oben"|"mitte", frei: boolean, hinweise: string[]}}
 */
export function lageWaehlen(funde, { masse, layout }) {
  const ergebnis = { lage: "unten", frei: true, hinweise: [] };
  if (masse.hoehe <= masse.breite || !funde?.gesichter?.length) return ergebnis;
  // Zu selten gefunden: lieber nichts ändern als raten
  if (funde.gesichter.length < Math.max(2, funde.bilder * 0.4)) return ergebnis;

  const felder = funde.gesichter.map((g) => ({ oben: g.y - 0.1 * g.h, unten: g.y + 1.05 * g.h, stirn: g.y + 0.25 * g.h }));
  const verdeckt = (lage) => {
    const b = untertitelBereich(lage, { masse, layout });
    return felder.filter((f) => f.oben < b.unten && f.unten > b.oben).length / felder.length;
  };
  const anteile = Object.fromEntries(LAGE_REIHENFOLGE.map((lage) => [lage, verdeckt(lage)]));
  const frei = LAGE_REIHENFOLGE.find((lage) => anteile[lage] <= 0.2);
  if (frei) {
    ergebnis.lage = frei;
  } else {
    ergebnis.lage = LAGE_REIHENFOLGE.reduce((beste, lage) => (anteile[lage] < anteile[beste] ? lage : beste));
    ergebnis.frei = false;
    ergebnis.hinweise.push("Dein Gesicht füllt viel vom Bild – die Untertitel verdecken es überall ein Stück. Nächstes Mal einen Schritt zurück oder das Handy weiter weg halten.");
  }

  // Logo oben (ab 14 % der Höhe, etwa 10 % hoch): Reicht die Stirn hinein, ist der Kopf zu weit oben
  const median = (werte) => werte.sort((a, b) => a - b)[Math.floor(werte.length / 2)];
  if (layout.logo && median(felder.map((f) => f.stirn)) < 0.24) {
    ergebnis.hinweise.push("Dein Kopf reicht bis ins Logo. Nächstes Mal das Handy etwas höher halten oder etwas mehr Abstand nehmen.");
  }
  return ergebnis;
}

/**
 * Lage für einen Beitrag: „auto“ wählt anhand der Gesichter in allen Clips des Schnitts, sonst gilt die gewählte.
 * @param {object} o
 * @param {{funde:object|null, quelle:{breite:number,hoehe:number}}[]} o.quellen Fundstellen je Clip
 * @returns {{lage:string, automatisch:boolean, hinweise:string[]}}
 */
export function lageFuer({ e, quellen, masse }) {
  if (e.untertitelLage !== "auto") return { lage: e.untertitelLage ?? "unten", automatisch: false, hinweise: [] };
  const mit = quellen.filter((q) => q.funde);
  const funde = mit.length
    ? {
        bilder: mit.reduce((n, q) => n + q.funde.bilder, 0),
        gesichter: mit.flatMap((q) => q.ausschnitt ? gesichterImAusschnitt(q.funde.gesichter, q.quelle, q.ausschnitt, masse)
          : q.funde.gesichter.map((g) => aufZielflaeche(g, q.quelle, masse, e.anpassen))),
      }
    : null;
  const logoOben = e.logo !== "kein" && !String(e.logoPosition).includes("unten");
  const wahl = lageWaehlen(funde, { masse, layout: { position: POSITION_HOCHKANT, zeilen: 1, logo: logoOben } });
  return { lage: wahl.lage, automatisch: true, hinweise: wahl.hinweise };
}
