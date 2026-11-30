"""The Bigrams view: the v2 bigram table, browsed one note at a time, and Jae's marks on its bigrams.

Pick a note and its finger; every note that can come next is listed by interval, at every place it can sit, with
every finger, each with what the fretting hand model says about the move (grip.optimiser.bigrams). Picking one
makes it the current note, so a phrase grows note by note.

Marks = the blind case study (docs/design_spec_v2.md §8): Jae plays a bigram and marks it comfy, stretch or no,
before seeing the model's verdict. They live in one JSON file on storage, rewritten whole on every change.
A mark and a verdict agree when: comfy = comfy, stretch = stretch, no = hand_moves.
A round = a fixed list of bigrams Claude picked for marking, played one at a time in the view's Round mode.
"""

import json
import os
import threading
from dataclasses import dataclass
from datetime import datetime
from functools import lru_cache
from pathlib import Path
from typing import Any

import yaml

from grip.core.guitar import GuitarSetup, Position, candidate_positions, load_guitar_setup
from grip.core.hand import HandProfile, load_hand_profile
from grip.optimiser.bigrams import (FINGERS, BigramPrice, FingeredNote, FrettingHandCosts, load_fretting_hand_costs,
                                    price_bigram)
from grip.pipelines.optimiser_run import load_run_config

MARKS_FORMAT = {"name": "grip_bigram_marks", "version": "0.1"}
MARKS = ("comfy", "stretch", "no")
# The verdict each mark agrees with
MARK_AGREES_WITH = {"comfy": "comfy", "stretch": "stretch", "no": "hand_moves"}


@dataclass(frozen=True)
class BigramModel:
    """What a bigram is priced with: the guitar, the player's hand profile and the fretting hand's knobs."""

    guitar: GuitarSetup
    profile: HandProfile
    costs: FrettingHandCosts


@lru_cache(maxsize=4)
def load_bigram_model(run_config_path: Path) -> BigramModel:
    """Load the guitar, hand profile and cost knobs a v2 run config points to (read once per config).

    Args:
        run_config_path: Path to a configs/optimiser/optimiser_run_v2.*.yaml file.
    """
    run_config = load_run_config(run_config_path)
    return BigramModel(load_guitar_setup(run_config["guitar_setup"]), load_hand_profile(run_config["hand_profile"]),
                       load_fretting_hand_costs(run_config["cost_config"]))


def read_fingered_note(raw: Any, guitar: GuitarSetup) -> FingeredNote:
    """A note sent by the page ({"string", "fret", "finger"}), checked against the guitar.

    Raises ValueError if it's off the neck, or its finger doesn't fit (an open string has finger 0, a fretted note 1–4).
    """
    try:
        string, fret, finger = int(raw["string"]), int(raw["fret"]), int(raw["finger"])
    except (KeyError, TypeError, ValueError):
        raise ValueError("a note needs a string, a fret and a finger") from None
    if not 1 <= string <= guitar.string_count or not 0 <= fret <= guitar.highest_fret:
        raise ValueError(f"string {string} fret {fret} is off the neck")
    if (fret == 0) != (finger == 0) or finger not in (0, *FINGERS):
        raise ValueError("an open string takes finger 0, a fretted note a finger from 1 to 4")
    return FingeredNote(Position(string, fret), finger)


def verdict_of(price: BigramPrice) -> str:
    """The model's verdict on a bigram, in the words a mark is compared with: comfy, stretch or hand_moves.

    Read from the finger pair's state, not from the price: a bigram inside the stretch stays "stretch" even where
    shifting the hand comes out cheaper, because the marks calibrate where comfy and clean max sit.
    """
    if price.finger_state in ("crossed", "past_clean_max"):
        return "hand_moves"
    if price.finger_state == "same_finger":
        return "hand_moves" if price.hand_shift_mm > 0 else "comfy"
    return "stretch" if price.finger_state == "stretch" else "comfy"


def bigram_row(next_note: FingeredNote, price: BigramPrice) -> dict[str, Any]:
    """One way to play the next note, as the page shows it."""
    return {
        "string": next_note.position.string, "fret": next_note.position.fret, "finger": next_note.finger,
        "state": price.finger_state, "verdict": verdict_of(price), "price": price.total,
        "gap_mm": price.gap_mm, "comfy_mm": price.comfy_mm, "clean_max_mm": price.clean_max_mm,
        "hand_shift_mm": price.hand_shift_mm,
        "squeeze": price.squeeze, "stretch": price.stretch, "hand_shift": price.hand_shift,
    }


def next_notes(model: BigramModel, current: FingeredNote, largest_interval: int) -> dict[str, Any]:
    """Every note that can follow the current one, by interval: each place it can sit, with each finger, priced.

    Args:
        model: The guitar, hand profile and cost knobs.
        current: The bigram's first note.
        largest_interval: Intervals from this many semitones below to this many above are listed.

    Returns:
        {"note": the current note + its pitch, "intervals": [{"interval", "rows"}]}; only intervals the neck can play.
    """
    scale_length_mm = model.guitar.scale_length_mm
    pitch = model.guitar.tuning[current.position.string - 1] + current.position.fret
    intervals = []
    for interval in range(-largest_interval, largest_interval + 1):
        rows = []
        for position in candidate_positions(pitch + interval, model.guitar):
            for finger in (FINGERS if position.fret > 0 else (0,)):
                next_note = FingeredNote(position, finger)
                rows.append(bigram_row(next_note, price_bigram(current, next_note, model.profile, model.costs,
                                                               scale_length_mm)))
        if rows:
            intervals.append({"interval": interval, "rows": rows})
    note = {"string": current.position.string, "fret": current.position.fret, "finger": current.finger, "pitch": pitch}
    return {"note": note, "intervals": intervals}


def mark_key(previous: FingeredNote, next_note: FingeredNote) -> str:
    """A bigram's name in the marks file and on the page: "string:fret:finger>string:fret:finger"."""
    return ">".join(f"{note.position.string}:{note.position.fret}:{note.finger}" for note in (previous, next_note))


def read_mark_key(key: str) -> tuple[FingeredNote, FingeredNote]:
    """A bigram's name ("string:fret:finger>string:fret:finger") back into its two notes."""
    previous, next_note = (FingeredNote(Position(string, fret), finger)
                           for string, fret, finger in (map(int, note.split(":")) for note in key.split(">")))
    return previous, next_note


def load_round(round_path: Path, guitar: GuitarSetup) -> dict[str, Any]:
    """A round of the blind case study: the bigrams to mark, in order (configs/gp_viewer/bigram_round_*.yaml).

    Args:
        round_path: The round file.
        guitar: The guitar the bigrams must fit.

    Returns:
        {"name", "bigrams": [{"bigram", "group", "previous", "next"}]}, notes as {"string", "fret", "finger"}.
        Raises ValueError naming the first bigram that doesn't fit the guitar.
    """
    content = yaml.safe_load(Path(round_path).read_text())
    bigrams = []
    for entry in content["bigrams"]:
        try:
            notes = [read_fingered_note({"string": string, "fret": fret, "finger": finger}, guitar)
                     for string, fret, finger in (note.split(":") for note in entry["bigram"].split(">"))]
        except ValueError as error:
            raise ValueError(f"round bigram {entry['bigram']}: {error}") from None
        previous, next_note = ({"string": note.position.string, "fret": note.position.fret, "finger": note.finger}
                               for note in notes)
        bigrams.append({"bigram": entry["bigram"], "group": entry["group"], "previous": previous, "next": next_note})
    return {"name": content["name"], "bigrams": bigrams}


class MarkStore:
    """The marks file, held in memory and saved after each change (one writer: this server)."""

    def __init__(self, path: Path):
        self.path = path
        self.lock = threading.Lock()
        content = json.loads(path.read_text()) if path.is_file() else {"marks": []}
        # Bigram key → mark record
        self.marks: dict[str, dict[str, Any]] = {record["bigram"]: record for record in content["marks"]}

    def set_mark(self, previous: FingeredNote, next_note: FingeredNote, mark: str | None) -> None:
        """Mark a bigram comfy, stretch or no; None takes its mark away."""
        if mark is not None and mark not in MARKS:
            raise ValueError(f"a mark is one of {', '.join(MARKS)}")
        key = mark_key(previous, next_note)
        with self.lock:
            if mark is None:
                self.marks.pop(key, None)
            else:
                self.marks[key] = {"bigram": key, "mark": mark, "marked_at": datetime.now().isoformat(timespec="seconds")}
            self.save()

    def save(self) -> None:
        """Write the whole file: to a temp file first, then swapped in, so a crash never leaves half a file."""
        self.path.parent.mkdir(parents=True, exist_ok=True)
        marks = sorted(self.marks.values(), key=lambda record: record["bigram"])
        temporary = self.path.with_suffix(".tmp")
        temporary.write_text(json.dumps({"format": MARKS_FORMAT, "marks": marks}, indent=1))
        os.replace(temporary, self.path)

    def against_the_model(self, model: BigramModel) -> dict[str, Any]:
        """Every mark next to what the model says about its bigram now.

        Returns:
            {"marks": {bigram key: {"mark", "verdict", "state", "price", "agrees"}}, "marked", "disagree"}.
        """
        compared = {}
        for key, record in self.marks.items():
            previous, next_note = read_mark_key(key)
            price = price_bigram(previous, next_note, model.profile, model.costs, model.guitar.scale_length_mm)
            verdict = verdict_of(price)
            compared[key] = {"mark": record["mark"], "verdict": verdict, "state": price.finger_state,
                             "price": price.total, "agrees": MARK_AGREES_WITH[record["mark"]] == verdict}
        return {"marks": compared, "marked": len(compared),
                "disagree": sum(1 for record in compared.values() if not record["agrees"])}
