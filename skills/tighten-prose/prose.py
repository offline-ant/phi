#!/usr/bin/env python3
"""Tighten prose: plot its sentence rhythm, or ask a model for removable words, one paragraph per call.

Usage: prose.py rhythm FILE [FIRST [LAST]]
       prose.py cuts FILE [FIRST [LAST]] -- COMMAND [ARG...]

FILE is Markdown or plain text. FIRST and LAST select paragraph numbers.
COMMAND reads a prompt on stdin and prints the model's answer.
"""
import re
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor

CALLS_AT_ONCE = 6
CALL_TIMEOUT_S = 240

CUTS_PROMPT = """You are a copy editor with one job: cutting words. Below is a whole text, for context only, and then one paragraph of it. Work on that one paragraph and nothing else.

Find every word or group of words that can be removed from the paragraph without changing what it says. Go sentence by sentence, and propose each cut separately so the author can accept or refuse it on its own. A whole sentence counts as a cut when the rest of the text already says it.

Rules:
- Cuts only. Do not replace a word with a different word, reorder, or rewrite. A cut may need a tiny repair (a capital letter, an article, punctuation); nothing more.
- The sentence must stay grammatical and true after the cut.
- Keep the author's voice. Do not cut a word that carries meaning, a defined term, or a repetition that the rhythm depends on; if such a cut is still worth it, propose it and say what is lost.
- Code, names and {{placeholders}} are not candidates.

Output, nothing else, one line per cut:
CUT: "<exact words removed>" || AFTER: "<the whole sentence after the cut>" || LOSES: <what nuance is lost, in at most 12 words, or "nothing">

If the paragraph has no removable words, output exactly: NONE
"""


def paragraphs(text):
    """The prose paragraphs of a Markdown or plain text: no front matter, code blocks, headings, HTML tags or link targets."""
    text = re.sub(r"\A---\n.*?\n---\n", "", text, flags=re.S)
    text = re.sub(r"^(```|~~~).*?^\1[ \t]*$", "", text, flags=re.S | re.M)
    lines = []
    for line in text.split("\n"):
        skip = re.match(r"\s*(:::|#|<(img|iframe|noscript)\b)", line) or re.fullmatch(r"\s*<[^>]+>\s*", line)
        lines.append("" if skip else re.sub(r"<[^>]+>", "", line))
    found = []
    for block in re.split(r"\n[ \t]*\n", "\n".join(lines)):
        block = re.sub(r"\{[#.][^}]*\}", "", block)  # Pandoc attributes
        block = re.sub(r"\[\^[^\]]+\]:?", "", block)  # footnote marks
        block = re.sub(r"\[([^\]]+)\]\([^)]*\)", r"\1", block)  # links keep their text
        block = re.sub(r"^\s*(>|:)\s+", "", block, flags=re.M)  # quote and definition markers
        block = re.sub(r"[ \t]*\n[ \t]*(?![-*] )", " ", block).strip()  # unwrap lines; list items stay on their own
        if re.search(r"[A-Za-z]", block):
            found.append(block)
    return found


def sentences(paragraph):
    """The sentences of one paragraph; a list item starts a sentence."""
    parts = re.split(r"""(?:(?<=[.?!])|(?<=[.?!]["')*]))\s+(?=["'(*`\[]?[A-Z])|\n""", paragraph)
    return [part.strip() for part in parts if re.search(r"[A-Za-z]", part)]


def syllables(word):
    """An estimate of a word's spoken syllables: its vowel groups, less a silent final e."""
    letters = re.sub(r"[^a-z]", "", word.lower())
    groups = len(re.findall(r"[aeiouy]+", letters))
    silent = groups > 1 and letters.endswith("e") and not letters.endswith(("le", "ee"))
    return max(1, groups - silent)


def rhythm(found, first, last):
    """One line per sentence: words, syllables, a bar of one block per word, and how the sentence starts."""
    lines = []
    for number, paragraph in enumerate(found, 1):
        if not first <= number <= last:
            continue
        lines.append(f"[{number}]")
        for sentence in sentences(paragraph):
            words = re.findall(r"[A-Za-z][A-Za-z'’-]*", sentence)
            spoken = sum(map(syllables, words))
            start = " ".join(re.sub(r"[*`]", "", sentence).split()[:4])
            lines.append(f"  {len(words):2d}w {spoken:3d}s  {'█' * len(words):<32}  {start}…")
    return "\n".join(lines)


def ask(command, prompt):
    """Run the model command with the prompt on its stdin; its stdout is the answer."""
    try:
        done = subprocess.run(command, input=prompt, capture_output=True, text=True, timeout=CALL_TIMEOUT_S)
    except subprocess.TimeoutExpired:
        return False, f"{command[0]} gave no answer within {CALL_TIMEOUT_S} s"
    except OSError as error:
        return False, f"{command[0]} did not start: {error}"
    if done.returncode != 0:
        return False, f"{command[0]} exited {done.returncode}: {done.stderr.strip()[-300:]}"
    return True, done.stdout.strip()


def cuts(found, first, last, command):
    """Ask the command for the removable words of each paragraph in range, a few calls at a time.

    Returns the report, in paragraph order, and the number of calls that failed.
    """
    page = "\n\n".join(f"[{number}] {paragraph}" for number, paragraph in enumerate(found, 1))
    wanted = [number for number in range(1, len(found) + 1) if first <= number <= last]

    def one(number):
        prompt = f"{CUTS_PROMPT}\n=== THE TEXT (context only) ===\n{page}\n\n=== THE PARAGRAPH TO WORK ON: [{number}] ===\n{found[number - 1]}\n"
        return ask(command, prompt)

    with ThreadPoolExecutor(CALLS_AT_ONCE) as pool:
        answers = list(pool.map(one, wanted))
    report = "\n".join(
        f"## [{number}] {found[number - 1].splitlines()[0][:70]}\n{answer if ok else 'FAILED: ' + answer}\n"
        for number, (ok, answer) in zip(wanted, answers)
    )
    return report, sum(not ok for ok, _ in answers)


def main(args):
    split = args.index("--") if "--" in args else len(args)
    own, command = args[:split], args[split + 1:]
    usage = "Usage: prose.py rhythm FILE [FIRST [LAST]] | prose.py cuts FILE [FIRST [LAST]] -- COMMAND [ARG...]"
    if not 2 <= len(own) <= 4 or own[0] not in ("rhythm", "cuts") or (own[0] == "cuts") != bool(command):
        raise SystemExit(f"tighten-prose: {usage}")
    try:
        first = int(own[2]) if len(own) > 2 else 1
        last = int(own[3]) if len(own) > 3 else first if len(own) > 2 else sys.maxsize
    except ValueError:
        raise SystemExit(f"tighten-prose: {usage}")
    if first < 1 or last < first:
        raise SystemExit(f"tighten-prose: {usage}")
    try:
        with open(own[1], encoding="utf-8") as file:
            found = paragraphs(file.read())
    except OSError as error:
        raise SystemExit(f"tighten-prose: {error}")
    if own[0] == "rhythm":
        print(rhythm(found, first, last))
        return
    report, failed = cuts(found, first, last, command)
    print(report)
    if failed:
        raise SystemExit(f"tighten-prose: {failed} paragraph(s) got no answer; see FAILED above")


if __name__ == "__main__":
    main(sys.argv[1:])
