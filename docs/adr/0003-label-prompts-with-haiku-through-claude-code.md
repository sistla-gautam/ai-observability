# Label prompts with Haiku through Claude Code

Cost by type of work needs each prompt sorted into a kind. A low-cost model does it: Claude Haiku, called with `claude -p`, so the tool holds no API key. It is off until someone turns it on, because it sends prompt text to a model. That is the same company and account the prompt first went to.

Only the label, and whether the prompt repeats an earlier request, are stored. The text is read from the transcript when needed and never written to the database.

- **Labelling runs save no transcript and load no settings.** Otherwise they would be imported, labelled in turn and counted as usage.
- **The model repeats the first words of each message before its label.** Without that, labels in a list of 20 slipped onto the neighbouring message and only 13 of 30 were right.
- **Replies are not labelled.** They would send over four times as much text, and no planned view needs them.

Accuracy was checked on 30 December 2026. 60 prompts were labelled by Claude Opus 5.6 without seeing Haiku's answers, allowing more than one label where a prompt was ambiguous. Two runs of the same setup got 47 and 42 of 60 right, about three in four. Letting Haiku think first got 45, and tighter definitions got 39, so neither was kept. "Other" is used too often. The labels are good enough to see where cost goes, not to judge a single prompt.
