# [spamofthetimes.com](https://spamofthetimes.com)

![Screenshot of a chart entitled 'spam of the times' showing the count of spam texts received per day betwen September 2022 and February 2024](https://raw.githubusercontent.com/scottleechua/spam-of-the-times/main/site/assets/header_spamofthetimes.png)

Interactive demo / dataviz for my [public dataset](https://github.com/scottleechua/data/tree/main/spam-and-marketing-sms) `spam-and-marketing-sms`, which contains every text message I've received since September 2022.

## Tech stack

- Static HTML, CSS, and JavaScript hosted on Cloudflare Workers Static Assets.
- pandas and Plotly prepare statistics and chart data at build time. Plotly.js renders the interactive chart in the browser; the message dropdown filters locally.
- Cookieless analytics with [GoatCounter](https://github.com/arp242/goatcounter).

## Local development

Deployment inputs live in `site/`: the generator (`build.py`), page sources, assets, dependencies, runtime versions, and Cloudflare configuration. Tests, maintenance scripts, CI workflows, and documentation stay at the repository root.

Requires Python 3.15+, Node.js 24+, npm, [Make](https://www.gnu.org/software/make/), and [uv](https://docs.astral.sh/uv/).

```sh
make init
make dev
```

Open http://127.0.0.1:8050. Build output is generated in `site/dist/`; the downloaded CSV and generated files are ignored by Git.

## Deploy to Cloudflare Workers

- **Root directory:** `site`
- **Build command:** `npm run build`
- **Deploy command:** `npm run deploy`
- **Build watch paths — include:** `site/*`
- **Build watch paths — exclude:** leave empty

Keep automatic dependency installation enabled. Runtime versions come from `site/.node-version` and `site/.python-version`; no custom build variables or application secrets are needed.

To validate locally without publishing, run:

```sh
make init
make check
```

## Acknowledgements

Thanks to Xiu Ting Foong for the website name!

## Contribute

For bug reports or features, please open an issue before making a pull request.

## License

This repo, excluding ***website content***, is made available under the [MIT License](/LICENSE), where website content is defined as

- the prose writing in [`site/templates/index.html`](site/templates/index.html), e.g., text in `<p>`, `<ol>`, and `<a>` elements; and
- this `README`.

In the event I add to this website, I may update this definition to include some elements contained in the update.

Website content &copy; 2024 Scott Lee Chua, all rights reserved.
