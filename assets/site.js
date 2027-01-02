"use strict";

async function loadJSON(url) {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`Could not load ${url}: ${response.status}`);
    return response.json();
}

async function initializeChart() {
    const chart = document.getElementById("message-chart");
    try {
        const { figure, config } = await loadJSON("/chart.json");
        await Plotly.newPlot(chart, figure.data, figure.layout, config);
    } catch (error) {
        chart.textContent = "The chart could not load. Please refresh the page to try again.";
        console.error(error);
    }
}

async function initializeMessages() {
    const dropdown = document.getElementById("filter_dropdown");
    const table = document.getElementById("table-container");
    const status = document.getElementById("table-status");
    dropdown.disabled = true;
    try {
        const messages = await loadJSON("/messages.json");
        function renderMessages() {
            const category = dropdown.value;
            const rows = messages[category].map((message) => {
                const row = document.createElement("tr");
                const cell = document.createElement("td");
                // SMS content is untrusted text, never HTML or clickable markup.
                cell.textContent = message;
                row.append(cell);
                return row;
            });
            table.replaceChildren(...rows);
            status.textContent = `${rows.length.toLocaleString()} ${category} messages, newest first.`;
            table.closest(".message-table").scrollTop = 0;
        }
        dropdown.addEventListener("change", renderMessages);
        dropdown.disabled = false;
        renderMessages();
    } catch (error) {
        status.classList.remove("visually-hidden");
        status.textContent = "The messages could not load. Please refresh the page to try again.";
        console.error(error);
    }
}

initializeChart();
initializeMessages();
