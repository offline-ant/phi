---
name: tighten-prose
description: Tighten a prose draft and check its flow - collect removable words per paragraph with a cheap model, plot sentence length in words and syllables, then decide cuts and pacing with the author. Use when a text must get shorter, plainer or read more evenly.
---

# Tighten prose

Use this on a draft whose content is settled. It removes words and adjusts
pacing; it does not restructure or add content. The author decides every
change: you collect candidates, sort them and propose.

`prose.py`, in this skill's directory, does the mechanical parts. It needs only
Python 3. It reads Markdown or plain text and numbers the prose paragraphs;
front matter, code blocks, headings and HTML tags are left out.

## 1. Plot the rhythm

```sh
python3 /absolute/path/to/tighten-prose/prose.py rhythm draft.md
python3 /absolute/path/to/tighten-prose/prose.py rhythm draft.md 4 9   # paragraphs 4 to 9
```

```text
[4]
   6w  10s  ██████             On a computer, copying…
   5w   7s  █████              So sharing should be…
   3w   3s  ███                It is not.…
```

One line per sentence: words, estimated syllables, one block per word. Keep
this plot to compare with after the cuts.

## 2. Collect cuts, one paragraph per model call

```sh
python3 /absolute/path/to/tighten-prose/prose.py cuts draft.md -- claude -p --model haiku --tools "" --no-session-persistence
python3 /absolute/path/to/tighten-prose/prose.py cuts draft.md 4 9 -- claude -p --model haiku --tools "" --no-session-persistence
```

The command after `--` is any program that reads a prompt on stdin and prints
the answer. Each call gets the whole text as context and one paragraph to work
on, so a small model keeps its attention on that paragraph and finds more than
one pass over the page does. Use the cheapest model that follows the output
format. A Pi agent cannot start `pi` in print mode from bash; use another
model CLI. Redirect the report to a file: a page gives over a hundred lines.

```text
## [7] Most apps settle this for you: one set of rules, kept on one server.
CUT: "A piece of" || AFTER: "Information moves only when …" || LOSES: the sense that items move one at a time
```

A paragraph without candidates answers `NONE`. A call that fails shows
`FAILED` and the script exits 1; run that paragraph number again.

## 3. Sort the candidates

The proposals are suggestions from a small model. Read each `AFTER` sentence
in its paragraph and sort it:

- **Take** when the sentence says the same and stays true: a filler
  (`also`, `then`, `that`), a word the context already gives, a doubled
  preposition, a second mention of the subject.
- **Refuse** when the cut removes a fact, a direction, a scope
  (`in this example`), a defined term, a logical link (`so`, `because`), or
  a repetition the rhythm depends on.
- A choice the author made on purpose is not a candidate. List it apart.

Show the author both lists, each cut with its resulting sentence and your
reason in a few words. For a long text, show every candidate for the part the
author is working on and only the ones you would take for the rest; name the
report file. Apply nothing before the author answers.

## 4. Apply, plot again, review the pacing

Apply the accepted cuts and run `rhythm` again. Read the plot one paragraph
at a time:

- **Flat paragraph.** Several sentences of about the same length in a row
  read as a drone. One short sentence among them is enough.
- **Key sentence too long.** The sentence that introduces the main term or
  makes the point is the long one, with the term in a clause. Split it so the
  point stands alone.
- **Long opener.** A paragraph that starts with its longest sentence is hard
  to enter.
- **Heavy syllables.** A sentence with few words but many syllables is dense
  with long words. This matters early in a text and less in reference parts.
- **Dense block.** Many sentences in one paragraph with a turn in the middle:
  start a new paragraph at the turn.
- A list of parallel examples may stay even. Short, short, long is a shape
  that works; so is one long sentence closed by a short one.

Propose tweaks that add no words: split a sentence at a comma or colon, break
a paragraph, join two fragments. Give the word counts before and after.
Propose a rewrite only when the author asks.

## Limits

- Syllables are counted from vowel groups. Compare sentences with them; do
  not quote them as exact.
- Sentences split at `.`, `?` or `!` before a capital letter, and at list
  items. An abbreviation before a capital splits wrongly.
- The model can propose a cut that makes the sentence false or ungrammatical.
  You check every one; the author sees only checked candidates.
