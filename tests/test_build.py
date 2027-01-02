"""Regression checks for the static site's data and generated assets."""

import csv
import datetime
import json
import tempfile
import unittest
import xml.etree.ElementTree as ET
from pathlib import Path

from app import build, write_sitemap


class StaticBuildTests(unittest.TestCase):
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

            write_sitemap(output)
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
                    ]
                )

            build(dataset, output)
            messages = json.loads((output / "messages.json").read_text())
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
