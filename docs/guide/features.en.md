**English** | [中文](features.zh.md)

[← Back to README](../../README_en.md)

# Feature guide

## How it differs from writing a novel in an AI chat

When you write a long novel in a chat window, the usual problems are contradictions, forgotten foreshadowing, and later chapters that break after you edit an earlier one. Pagekin keeps this in the book's data instead of in a conversation that keeps growing.

- **Context is built per chapter**: each chapter gets the blueprint, characters, worldbuilding, earlier summaries, previous chapter, threads, and related knowledge-base passages it needs. The whole book never has to fit in one conversation.
- **Character states follow the chapter**: chapter N uses the states and relationships as of chapter N, so filling in an earlier chapter does not leak later events.
- **Threads have due dates**: the threads this chapter should handle go into the prompt, review checks them, and you confirm when one is resolved.
- **Edits come with an impact list**: before a final is replaced, Pagekin lists what it affects, and the AI can then revise only the later blueprints.
- **AI never overwrites your text directly**: revisions, annotation edits, inferred settings, and relationship changes appear as diffs or suggestions for you to accept.
- **Your books stay local, and you pick the model**: data lives in a local SQLite database and your book folder. The model can be a cloud API or a local model. With a cloud model, prompts and context go to the provider you choose; see [Data, privacy, and FAQ](faq.en.md).

## What it does

Pagekin works in the order a novel gets written: you are the author, it is your page. Each step is saved in the book and feeds the next one. You can start writing yourself without configuring a model first, or let AI draft when you want, and you confirm every step.

### Library: all your books in one place

The library lists every book you have written. Select a cover to preview it: the current step, word count, final chapters, and characters. Book covers support paper-and-ink designs, uploaded images, and AI illustrations, all preserved through archive export and restore. You can start a new book or import a copy of a project from an older version.

![Library with two books on the shelf and the preview and progress of "Lighthouse" on the right](../assets/readme/screens/en/library.webp)

### Breakdown, imitation, continuation, and rewriting

The library offers three import options: Import my manuscript, Learn writing style, and Decompose reference book. It accepts `.txt`, `.md`, `.text`, and `.epub` files. The separate style-sample extractor on the Setup page accepts `.txt`, `.md`, and `.docx` files.

- **Import my manuscript**: preview detected chapters before importing, keeping prologues and Chapter 0 distinct from Chapter 1. The chapters you already wrote are imported by chapter number as finalized text, and AI continues the following chapters from those characters and events. You can also select "Also infer settings, architecture, characters, and blueprints". Blueprints are inferred only for chapters that have none. Other inference only fills empty fields, and results that differ from your content appear as suggestions you adopt one at a time. If an import stops, "Continue import" finishes it without redoing committed batches.
- **Learn writing style**: previews the sample count and estimated usage, flags possible source names carried over from the reference text, and lets you confirm before applying the extracted style.
- **Decompose reference book**: AI breaks down the reference book's structure, extracts its style, infers chapter blueprints, and produces imitation constraints for your later writing. Results are stored separately on the "Analyzed novels" shelf in the knowledge base and never mix into your prose or book setup. You can pause at a safe checkpoint and resume from it after a pause, cancellation, or failure.
- **Continue a passage**: select text in the prose editor and choose Continue on the toolbar. AI writes on from that passage.
- **Rewrite**: to rewrite a whole chapter, use Revise. Write the direction you want, optionally check review notes, and compare the result with the original paragraph by paragraph to choose which version to keep. For a short passage, select it and use Refine, Expand, To dialogue, or "Revise with note" with your own instruction.

### Setup and architecture: build the story first

The setup page records the genre, audience, writing language, total chapters, and words per chapter. It includes a separate style-sample extractor for `.txt`, `.md`, and `.docx` files, and lets you record "Story secrets" with the chapter each character learns them so drafting, review, and revision respect character knowledge boundaries. The architecture page has four sections: premise, cast, worldbuilding, and plot outline. AI can generate each section (with a per-run model selector that does not alter global defaults), or you can write it yourself. When all four are confirmed, move on to chapter blueprints.

![Architecture page with the premise, cast, worldbuilding, and plot outline all confirmed](../assets/readme/screens/en/architecture.webp)

The cast is edited alongside the architecture. Each character has a profile, aliases, a current state, and a relationship graph. You can paste character cards or import them from a file. Renaming a character automatically syncs "Characters" and "Point of view" in chapter blueprints, asks you to confirm any ambiguous shared names, and flags chapters or outlines that still keep the old name.

![Cast page with four characters on the left and the profile of the protagonist Mara Lind on the right](../assets/readme/screens/en/cast.webp)

### Character timeline: characters as they are at chapter N

Above a character's current state, the cast page shows "Timeline · N changes". Expand it to see each chapter's state and relationship changes with their source. For changes recorded from a final, you can read the quoted text. When you edit a state by hand, you can choose the chapter it takes effect from. When a chapter finalized after that one brings a new change, the cast page updates as usual, and your entry stays in the timeline. If you have set a character's physical state and it plainly says they are dead, later chapters only suggest a change. If the character really is alive again, accept the state suggestion once and automatic updates resume.

- When you write or rewrite chapter N, the prompt uses character states and relationships from the timeline at chapter N, not the latest values. If you go back and fill in an earlier chapter, characters do not know what happens later.
- Finalization records relationship changes in the same request, with no extra requests. When a change differs from your setting, a pending suggestion offers Adopt, Keep my setting, and Decide later.
- New characters and relationships that the model proposes while it generates blueprints also become pending suggestions. You create each one, match it to an existing character, or skip it.

![Cast page, Current state: Mara Lind's timeline expanded, listing location, recent events, and her relation to The Keeper for chapters 4 and 3, with the source text of the chapter 4 relation open](../assets/readme/screens/en/timeline.webp)

### Chapter blueprints: plan each chapter before writing

The blueprint page plans the book chapter by chapter. Each chapter states the protagonist's goal, the conflict and turn, the suspense hook, and the characters who appear. AI can generate blueprints in chapter ranges (with a per-run model selector), and an interrupted run can continue. You can also revise a single field or a contiguous range of chapters together and adopt changes field by field.

The main button is "Write chapter N". The small popover next to it holds only the options for this run: which model to use and an optional line of author guidance. To write several chapters in a row, use "Batch write", up to 10 chapters at a time.

![Blueprint page with chapter 3 "The Fog Bell" selected and the options popover for "Write chapter 3" open](../assets/readme/screens/en/blueprint.webp)

Blueprints get two checks. Neither one blocks writing.

- **Notice on save**: when an AI-generated blueprint has two characters whose relationship contradicts the timeline, or includes a character who has died, the Blueprint page shows a notice with its basis. Select "This is intentional" to stop this notice in that chapter, or "Never remind me in this book" to stop the same notice throughout the book. Other contradictions are still reported.
- **AI check**: each click sends one model request that checks unfinalized blueprints against the character timeline and story-secret knowledge boundaries and lists the results by chapter. It works even before you finalize your first chapter; blueprints must be saved first. In a long book whose unfinalized blueprints do not fit in one request, only the earlier chapters are checked, and the result names the last one ("Checked through chapter N" or "AI check reached chapter N").

![Blueprint page after AI check: the summary says the check reached chapter 12, and chapter 6 shows the conflict, its basis, and a suggestion](../assets/readme/screens/en/check.webp)

### Story threads: reminders by due chapter

The Plot & threads page records where the main plot, subplots, and foreshadowing are planted, advanced, or resolved, chapter by chapter.

- When you write a chapter, Pagekin picks this chapter's tasks from due, overdue, and assigned threads. The prompt marks whether each one is overdue, and review checks them.
- The write popover shows "N threads to handle here". You can move a thread on by 1 or 3 chapters and undo it, or advance a thread that is not due yet.
- When review finds that a chapter resolved a thread, select "Confirm resolved" after finalization to record it. The thread page marks threads whose payoff chapter is beyond the planned chapter count.

### Manuscript: draft, review, revise, finalize

The single-chapter view takes a chapter from unwritten to final. In a new book, you can go straight to Chapters and choose "Write it myself" to start drafting manually without configuring a model or blueprint; AI features still require a configured model. After AI writes a draft, you can edit it yourself or ask AI to review it. When a draft ends naturally but is shorter than the target length, you can choose "Keep this draft" or "Expand scenes…"; in batch auto-finalization, a short draft pauses in "Needs confirmation" for your decision. The review report lists each note. You check or ignore each one, and you can add your own. Click the passage quoted in a note to jump to it in the text with the passage selected, ready to edit. The revision comes back as a paragraph-by-paragraph diff that preserves untouched formatting and automatically rechecks the merged changes, so nothing is overwritten. When it reads right, finalize the chapter.

![Single-chapter view: the setup, architecture, blueprint, and manuscript steps on the left, chapter 3 prose in the middle, and the review report on the right](../assets/readme/screens/en/chapter.webp)

While writing, AI receives this chapter's blueprint, the related characters, the worldbuilding, summaries of earlier chapters, the full previous chapter, the threads this chapter should handle, and related passages found in the knowledge base, not a chat transcript of the whole book.

- **Revise all annotations**: select text and choose "Add annotation". After you annotate several passages, select "Revise all (N)" to send them to the model together. Removed text shows in red and added text in green. You can edit, regenerate, or accept each change, or choose "Accept all". The chapter page keeps the annotation history.
- **Keyboard writing**: In the manuscript editor, Tab inserts a two-character-wide paragraph indent. A whole chapter can be written with the keyboard alone.
- **Find and replace**: on a chapter page, press Ctrl/⌘+F, or choose "Find and replace" from the "…" menu or the command palette (Ctrl/⌘+K). The find bar shows how many matches there are and which one you are on. After "Replace all" it shows how many were replaced, and Ctrl/⌘+Z undoes it. It covers the current chapter only. A finalized chapter can be searched but not changed until you choose "Reopen to edit".

![Chapter 4 after revising two annotations at once: removed text in red, added text in green, with Cancel and Accept all at the bottom right](../assets/readme/screens/en/annotate.webp)

### Post-processing, Reopen to edit, and Trash

After each chapter is finalized, Pagekin imports the final text into the knowledge base, generates chapter notes, and updates character states and relationships. If post-processing fails or is cancelled, the final text is already saved, and you can retry the unfinished steps. If a character state update fails or conflicts, it stays in the "Character state repairs" list so you can repair one or all chapters later (optionally with another model) or mark them handled.

- **Reopen to edit**: on a finalized chapter, select "Reopen to edit". The current final is copied into a reopened draft that you edit, review, and revise as usual. The finalize dialog first lists how the replacement affects later chapters, character states, and thread confirmations. The old final stays in version history as "Replaced final", read-only.
- **Check later blueprints**: after a replacement, the AI suggests changes for later unfinalized chapters, with the basis and a before-and-after view. You choose Accept or Don't use for each one. It changes blueprints only, never chapter text.
- **Trash**: when you choose "Delete manuscript…" on a finalized chapter, its text and all its versions go to the trash, where you can Restore or Delete permanently. "Delete chapter…" on a blueprint and "Delete this draft…" on a draft skip the trash and cannot be undone. After you delete a chapter in the middle, you can use "Rewrite chapter N" to write it again in place.

![Trash for "Fog Harbor": chapter 2 "Tide Voices" with its deletion time, word count, and version count, ready to restore or delete permanently](../assets/readme/screens/en/trash.webp)

### Knowledge base and search: find reference material while you work

- The knowledge base has three separate shelves: "Planning material", "Final chapters", and "Analyzed novels". Import reference material (`.txt`, `.md`, `.markdown`) onto Planning material; final chapters enter Final chapters during post-processing; reference-book breakdowns stay isolated on Analyzed novels. AI looks up planning material while drafting, reviewing, and revising. Missing finalized-chapter search entries can be restored and re-indexed in one click, and clearing planning material leaves finalized chapters and analyzed novels intact.
- With an embedding model, search is semantic, and passages from imported material, final chapters, and reference novels, and search queries, are sent to the embedding model. If you select "Check and rebuild vector index", one passage is sent to it for the check. If passages are missing from the index or you changed the model, the passages not yet indexed follow. You can keep writing during a rebuild, watch its progress, and stop it. "Continue rebuilding" later indexes only the rest. The embedding model is the one under Settings → Retrieval model. If none is set and the default model's profile is marked for embeddings, Pagekin uses the default model. Models you add on the AI models page are not marked. With neither, search is local full-text search, and Chinese queries are split into words so passages with only some of the words still match.
- Under Settings → Retrieval model, you can add an optional reranking model. Search then collects more passages, sends the query and those passages to the reranking model, reranks them, and keeps the most relevant ones. If reranking fails, results keep their original order.
- When you fill in a chapter in the middle, search does not return final text from that chapter or later ones, so the draft does not borrow later plot.

### Run sheet: see what AI is doing

Every generation run appears in the run sheet, with In progress, History, and Diagnostics tabs. You can watch the output as it is written and cancel at any time. A batch can be paused, and reference-book breakdowns can pause at a safe checkpoint and resume after a pause, cancellation, or failure. When a step makes no progress for 15 seconds, its card shows how long it has waited.

If a run fails, the text written so far is kept as a recovery card that you can adopt, copy, or dismiss. When Pagekin is in the background, it shows a system notification when writing, review, revision, finalization, or batch writing ends. Turn this off with "Notify me in the background" under Settings → Appearance.

![Run sheet writing chapter 3 with live output appearing sentence by sentence](../assets/readme/screens/en/run.webp)

### Versions, export, and backup

- **Version history**: every past version of a chapter is kept. Compare it with the current draft, or restore it as a new draft.
- **Export**: merged Markdown, one Markdown file per chapter, or plain text—all three formats support "Include story outline".
- **Backup**: archive a book on your computer or back it up to a WebDAV cloud you connect. Restoring always creates a new copy.

### Writing skills: bring your own writing rules

On the "Writing skills" settings page, drag in or choose a local single file (`SKILL.md`, `.md`, `.markdown`, `.txt`), skill folder, or ZIP archive, or enter the address of a skill on GitHub, to import a prompt-only writing skill, such as one that removes the typical AI tone, or one for a particular style or genre. Reference text files that SKILL.md cites are included. The app reads the skill and shows you its content before you install it, lets you scope it globally or to the current book, and binds it to the planning, drafting, review, or revision stage so every generation in that stage includes it.

Only self-contained prompt-only skill content is supported. Scripts, hooks, subagents, and tool requirements are not installed, so a skill cannot run code on your computer.

### Software Improvement Program: join or leave at any time

The Chinese interface asks first, and nothing starts until you select "参与" (Join) or turn it on yourself in Settings. After you join, Pagekin sends your feature usage anonymously once a week, to help us decide what to improve and what to remove. It also sends a few general facts, such as the version, the system, and a chapter-count range, plus progress through setup and first writing for new users. It does not send your writing, book titles, prompts, file paths, or API keys. Under Settings → About & updates you can see exactly what will be sent next and leave at any time. For the full list, see [What does the Software Improvement Program send?](faq.en.md#what-does-the-software-improvement-program-send)

### Dark theme and three interface languages

Appearance offers light and dark. The interface is available in Chinese, English, and Japanese. In the Japanese interface, run logs and some generation diagnostics are still in English. A book's writing language can be Chinese or English.

![Single-chapter view in the dark theme](../assets/readme/screens/en/chapter-dark.webp)

Try the [fiction workbench](../examples/fiction-workbench/README.md) with a scene of your own. Each exercise runs locally: check chapter headings, trace a missing handoff, compare drafts, or verify an exported table of contents. You can also [compare two lines of narration with a local Ollama model’s rewrite](https://www.orz.md/en/ai-novel-writer/#ollama-proof), or follow the [English first-use guide with real screenshots](https://www.orz.md/en/ai-novel-writer/#demo).

If Pagekin helps, star it on [the repository page](https://github.com/EthanYoQ/Pagekin).
