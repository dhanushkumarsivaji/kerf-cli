# Prices

kerf ships with a price list for current Claude, OpenAI and Gemini models, taken from each provider's official pricing page (see `kerf pricing list`). Prices change and new models appear, so kerf keeps the list fresh on its own:

- **Automatic refresh.** At most once a day, a normal command (`kerf report`, `kerf sync`, `kerf doctor`, …) downloads [LiteLLM's public price list](https://github.com/BerriAI/litellm) (one ~5 MB JSON file, MIT licensed) while it runs, and saves the prices that differ from the bundled list to `~/.kerf/pricing-cache.json`. A model kerf has no price for triggers an earlier refresh (at most once an hour, and once per model). The hook and the status line never download anything; they only note unknown models for the next command.
- **It only downloads.** It is a plain HTTPS GET of a public file. kerf uploads nothing and sends no data about you or your usage. The first time, kerf prints a one-line notice saying so.
- **Checked before use.** kerf ignores a download that is not valid JSON, is over 20 MB, or prices fewer than 80% of the models kerf knows. A price that moves by more than 5x keeps its old value, and kerf warns, naming the model. When offline, or behind a proxy that Node's `fetch` cannot use (Node ignores `HTTP_PROXY`), kerf keeps the last good download or the bundled prices.
- **Turn it off** with `KERF_PRICING_AUTO_REFRESH=0`, or in `~/.kerf/config.json`: `{"pricing": {"autoRefresh": false}}`. It is also skipped when `CI=true`.
- **Order of precedence:** your `~/.kerf/pricing.json` overrides come first, then the downloaded prices, then the bundled list. Downloaded prices older than the bundled list only add models; they never replace newer bundled prices.
- `kerf doctor` shows the bundled price date, when prices were last downloaded, whether auto-refresh is on, and any price kept because of a 5x change. `kerf pricing list` shows where each model's price comes from: `override`, `downloaded` or `bundled`.
- A short command that starts a refresh waits for it to finish (at most 10 s) before exiting. If the wait is longer than about a second, kerf prints one line saying so.

You can also refresh by hand:

```bash
kerf pricing update --dry-run   # see what changed (downloads LiteLLM's public price list)
kerf pricing update             # save the new prices to ~/.kerf/pricing.json
kerf pricing unknown            # models in your data that kerf cannot price
kerf pricing reprice            # re-cost messages that were stored at $0
```

kerf **never guesses** a price. A model it does not know is counted as **$0** and kerf prints a warning with the model name; `kerf doctor` lists these models too. Add them with `kerf pricing update --all`, or by hand in `~/.kerf/pricing.json` (same format as `kerf pricing list --json`).
