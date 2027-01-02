"""Regression checks for the static site's data and generated assets."""

import csv
import datetime
import io
import json
import tempfile
import unittest
import xml.etree.ElementTree as ET
from importlib.util import module_from_spec, spec_from_file_location
from pathlib import Path
from unittest.mock import patch

spec = spec_from_file_location(
    "site_build", Path(__file__).resolve().parents[1] / "site/build.py"
)
assert spec is not None and spec.loader is not None
builder = module_from_spec(spec)
spec.loader.exec_module(builder)


class StaticBuildTests(unittest.TestCase):
    def test_failed_download_preserves_local_snapshot(self):
        with tempfile.TemporaryDirectory() as temporary:
            dataset = Path(temporary) / "messages.csv"
            dataset.write_bytes(b"previous snapshot")
            with (
                patch.object(
                    builder.urllib.request,
                    "urlopen",
                    return_value=io.BytesIO(b"<html>error</html>"),
                ),
                self.assertRaises(ValueError),
            ):
                builder.refresh_data(dataset)
            self.assertEqual(dataset.read_bytes(), b"previous snapshot")

    def test_rejects_empty_dataset(self):
        with self.assertRaisesRegex(ValueError, "no usable messages"):
            builder.read_messages(
                io.StringIO("text,date-received,category\n<BLANK>,2024-01-01,spam\n")
            )

    def test_output_cannot_replace_input_directory(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            dataset = root / "messages.csv"
            dataset.write_text("keep me")
            with self.assertRaises(ValueError):
                builder.prepare_output(root, dataset)
            self.assertEqual(dataset.read_text(), "keep me")

    def test_sitemap_discovers_built_pages(self):
        with tempfile.TemporaryDirectory() as temporary:
            output = Path(temporary)
            for name in [
                "index.html",
                "about.html",
                "guides/index.html",
                "guides/hello world.html",
                "404.html",
                "guides/404.html",
                "assets/site.js",
                "messages.json",
            ]:
                page = output / name
                page.parent.mkdir(parents=True, exist_ok=True)
                page.write_text("")

            builder.write_sitemap(output)
            sitemap = ET.parse(output / "sitemap.xml").getroot()
            namespace = "{http://www.sitemaps.org/schemas/sitemap/0.9}"
            self.assertEqual(
                [
                    node.text
                    for node in sitemap.findall(f"{namespace}url/{namespace}loc")
                ],
                [
                    "https://spamofthetimes.com/",
                    "https://spamofthetimes.com/about",
                    "https://spamofthetimes.com/guides/",
                    "https://spamofthetimes.com/guides/hello%20world",
                ],
            )

    def test_build_preserves_chart_statistics_and_message_filtering(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            dataset = root / "messages.csv"
            output = root / "dist"
            with dataset.open("w", newline="") as handle:
                writer = csv.writer(handle)
                writer.writerow(["text", "date-received", "category"])
                writer.writerows(
                    [
                        ["  older spam", "2024-01-01", "spam"],
                        ["<script>alert('SMS')</script>", "2024-02-01", "spam"],
                        ["advertisement", "2024-01-02", "ads"],
                        ["public warning", "2024-01-03", "gov"],
                        ["notification text", "2024-01-04", "notifs"],
                        ["password text", "2024-01-05", "OTP"],
                        ["<BLANK>", "2024-03-01", "spam"],
                        ["", "2024-03-02", "spam"],
                        ["   ", "2024-03-03", "ads"],
                        ["missing date", "", "gov"],
                    ]
                )

            output.mkdir()
            (output / "removed-page.html").write_text("obsolete")
            (output / "removed-asset.js").write_text("obsolete")
            builder.build(dataset, output)
            self.assertFalse((output / "removed-page.html").exists())
            self.assertFalse((output / "removed-asset.js").exists())
            messages = json.loads(
                (output / "messages.json").read_text(),
                parse_constant=lambda value: self.fail(
                    f"Invalid JSON constant: {value}"
                ),
            )
            self.assertEqual(
                messages,
                {
                    "spam": ["<script>alert('SMS')</script>", "older spam"],
                    "ads": ["advertisement"],
                    "gov": ["public warning"],
                },
            )

            chart = json.loads((output / "chart.json").read_text())
            traces = chart["figure"]["data"]
            self.assertEqual(
                [trace["name"] for trace in traces],
                ["spam", "ads", "gov", "notifs", "OTP"],
            )
            self.assertEqual(
                [trace["visible"] for trace in traces],
                [True, "legendonly", "legendonly", "legendonly", "legendonly"],
            )
            self.assertEqual(sum(len(trace["x"]) for trace in traces), 6)
            self.assertEqual(len(chart["figure"]["layout"]["shapes"]), 2)
            self.assertTrue(chart["config"]["responsive"])
            self.assertFalse(chart["config"]["displayModeBar"])

            page = (output / "index.html").read_text()
            self.assertIn("By Feb 2024, I had archived 6 texts", page)
            self.assertIn("(33%): unsolicited", page)
            self.assertIn(f"2024–{datetime.datetime.now().year}", page)
            self.assertNotIn("{{", page)
            self.assertNotIn("<script>alert", page)
            for asset in [
                "assets/plotly.min.js",
                "assets/site.js",
                "assets/style.css",
                "assets/favicon.ico",
                "robots.txt",
                "sitemap.xml",
                "404.html",
                "_headers",
            ]:
                self.assertTrue((output / asset).is_file(), asset)
            self.assertFalse((output / "text-messages.csv").exists())
            sitemap = ET.parse(output / "sitemap.xml").getroot()
            namespace = "{http://www.sitemaps.org/schemas/sitemap/0.9}"
            self.assertEqual(sitemap.tag, namespace + "urlset")
            self.assertEqual(
                [
                    node.text
                    for node in sitemap.findall(f"{namespace}url/{namespace}loc")
                ],
                ["https://spamofthetimes.com/"],
            )


if __name__ == "__main__":
    unittest.main()
