"""Build the static site. No Python process is needed after deployment."""

import argparse
import datetime
import json
import shutil
import urllib.request
import xml.etree.ElementTree as ET
from pathlib import Path
from urllib.parse import quote

import pandas as pd
import plotly.express as px
from plotly.offline import get_plotlyjs

ROOT = Path(__file__).resolve().parent
SITE_URL = "https://spamofthetimes.com"
DATA_URL = "https://raw.githubusercontent.com/scottleechua/data/main/spam-and-marketing-sms/text-messages.csv"


def refresh_data(dataset):
    """Replace the local snapshot only after a successful download."""
    with urllib.request.urlopen(DATA_URL, timeout=60) as response:
        content = response.read()
    if not content:
        raise ValueError("Downloaded dataset is empty")
    dataset.write_bytes(content)


def write_sitemap(output):
    """Discover built HTML pages using Cloudflare's default clean URL rules."""
    paths = set()
    for page in output.rglob("*.html"):
        if page.name == "404.html":
            continue
        relative = page.relative_to(output)
        if page.name == "index.html":
            parent = relative.parent.as_posix()
            path = "/" if parent == "." else f"/{parent}/"
        else:
            path = f"/{relative.with_suffix('').as_posix()}"
        paths.add(path)

    sitemap = ET.Element("urlset", xmlns="http://www.sitemaps.org/schemas/sitemap/0.9")
    for path in sorted(paths):
        url = ET.SubElement(sitemap, "url")
        ET.SubElement(url, "loc").text = SITE_URL + quote(path, safe="/")
    ET.indent(sitemap, space="  ")
    ET.ElementTree(sitemap).write(
        output / "sitemap.xml", encoding="utf-8", xml_declaration=True
    )


def build(dataset, output):
    df = pd.read_csv(dataset, on_bad_lines="skip")

    df["text"] = df["text"].str.lstrip()
    df = df[df["text"] != "<BLANK>"]

    df["date-received"] = pd.to_datetime(df["date-received"]).dt.date
    num_days = (df["date-received"].max() - df["date-received"].min()).days + 1
    latest_month = df["date-received"].max().strftime("%b %Y")
    total_texts = len(df)

    def text_pct_generator(category):
        count = len(df[df["category"] == category])
        pct = count * 100 / total_texts
        return pct

    fig = px.histogram(
        df,
        x="date-received",
        nbins=int(num_days / 2),
        color="category",
        category_orders={"category": ["spam", "ads", "gov", "notifs", "OTP"]},
    )

    fig.add_vline(
        x="2023-07-30 12:00", line_width=2, line_dash="dash", line_color="black"
    )
    fig.add_vline(
        x="2024-07-22 12:00", line_width=2, line_dash="dash", line_color="red"
    )

    fig.add_annotation(
        text="---: SIM card<br>     registration<br>     deadline",
        align="left",
        showarrow=False,
        xref="paper",
        yref="paper",
        x=0.01,
        y=0.995,
        font={"color": "black"},
        borderwidth=0,
    )

    fig.add_annotation(
        text="---: POGOs<br>     banned<br>     in the PH",
        align="left",
        showarrow=False,
        xref="paper",
        yref="paper",
        x=0.01,
        y=0.845,
        font={"color": "red"},
        borderwidth=0,
    )

    fig.update_layout(
        legend={
            "orientation": "h",
            "yanchor": "bottom",
            "y": 1.02,
            "xanchor": "right",
            "x": 1,
        },
        legend_title=None,
        xaxis_title=None,
        xaxis_fixedrange=True,
        yaxis_fixedrange=True,
        font_family="Montserrat",
        margin={"l": 30, "r": 40, "b": 10},
    )

    fig.update_xaxes(tickprefix="<br>")
    fig.update_yaxes(ticksuffix="   ")

    # on first page load, show only spam and the legend
    fig.update_traces(visible="legendonly")
    fig.data[0].visible = True

    config = {"displayModeBar": False, "showTips": False}

    config["responsive"] = True
    replacements = {
        "LATEST_MONTH": latest_month,
        "TOTAL_TEXTS": f"{total_texts:,}",
        "YEAR": str(datetime.datetime.now().year),
        **{
            f"PCT_{category.upper()}": f"{text_pct_generator(category):.0f}"
            for category in ["spam", "ads", "gov", "notifs", "OTP"]
        },
    }
    page = (ROOT / "templates/index.html").read_text()
    for key, value in replacements.items():
        page = page.replace("{{" + key + "}}", value)

    output.mkdir(parents=True, exist_ok=True)
    ignore = shutil.ignore_patterns(".DS_Store")
    shutil.copytree(
        ROOT / "assets", output / "assets", dirs_exist_ok=True, ignore=ignore
    )
    shutil.copytree(ROOT / "static", output, dirs_exist_ok=True, ignore=ignore)
    (output / "assets/plotly.min.js").write_text(get_plotlyjs())
    (output / "index.html").write_text(page)
    (output / "chart.json").write_text(
        json.dumps(
            {
                "figure": json.loads(fig.to_json()),
                "config": config,
            }
        )
    )
    # Only publish text from the three browsable categories, as plain JSON strings.
    messages = {
        category: df[df["category"] == category]
        .sort_values(by="date-received", ascending=False)["text"]
        .tolist()
        for category in ["spam", "ads", "gov"]
    }
    (output / "messages.json").write_text(json.dumps(messages, ensure_ascii=False))
    write_sitemap(output)
    print(f"Built {output} from {len(df):,} messages")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--data", type=Path, default=ROOT / "text-messages.csv")
    parser.add_argument("--output", type=Path, default=ROOT / "dist")
    parser.add_argument(
        "--refresh-data",
        action="store_true",
        help="Download the latest public dataset before building",
    )
    args = parser.parse_args()
    if args.refresh_data or not args.data.exists():
        refresh_data(args.data)
    build(args.data, args.output)


if __name__ == "__main__":
    main()
