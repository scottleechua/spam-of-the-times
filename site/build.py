"""Build the static site. No Python process is needed after deployment."""

import argparse
import datetime
import io
import json
import shutil
import tempfile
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


def read_messages(source):
    """Load usable messages and reject responses that are not the expected CSV."""
    df = pd.read_csv(source, on_bad_lines="skip")
    required = {"text", "date-received", "category"}
    missing = required.difference(df.columns)
    if missing:
        raise ValueError(f"Dataset is missing columns: {', '.join(sorted(missing))}")
    df = df.dropna(subset=sorted(required)).copy()
    df["text"] = df["text"].astype(str).str.lstrip()
    df = df[~df["text"].isin(["", "<BLANK>"])].copy()
    if df.empty:
        raise ValueError("Dataset contains no usable messages")
    df["date-received"] = pd.to_datetime(df["date-received"]).dt.date
    return df


def refresh_data(dataset):
    """Validate a download before atomically replacing the local snapshot."""
    with urllib.request.urlopen(DATA_URL, timeout=60) as response:
        content = response.read()
    if not content:
        raise ValueError("Downloaded dataset is empty")
    read_messages(io.BytesIO(content))
    with tempfile.NamedTemporaryFile(dir=dataset.parent, delete=False) as handle:
        temporary = Path(handle.name)
        handle.write(content)
    try:
        temporary.replace(dataset)
    finally:
        temporary.unlink(missing_ok=True)


def prepare_output(output, dataset):
    """Clear a dedicated build directory without deleting source or input data."""
    if output.is_symlink():
        raise ValueError("Build output cannot be a symbolic link")
    output = output.resolve()
    project = ROOT.resolve()
    if (
        output == project
        or output in project.parents
        or (project in output.parents and output != project / "dist")
        or dataset.resolve().is_relative_to(output)
    ):
        raise ValueError(
            "Build output must be a separate directory from source and data"
        )
    if output.exists():
        shutil.rmtree(output)
    output.mkdir(parents=True)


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
    df = read_messages(dataset)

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

    prepare_output(output, dataset)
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
    (output / "messages.json").write_text(
        json.dumps(messages, ensure_ascii=False, allow_nan=False)
    )
    write_sitemap(output)
    print(f"Built {output} from {len(df):,} messages")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--data", type=Path, default=ROOT / "text-messages.csv")
    parser.add_argument(
        "--output",
        type=Path,
        default=ROOT / "dist",
        help="Dedicated output directory, replaced on each build",
    )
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
