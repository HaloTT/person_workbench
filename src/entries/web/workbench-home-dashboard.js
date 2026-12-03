const dashboardDateFormatter = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Asia/Shanghai",
  year: "numeric",
  month: "2-digit",
  day: "2-digit"
});

const dashboardSamples = [
  [7, 6, 8], [10, 8, 11], [6, 5, 7], [8, 8, 9], [4, 3, 10], [5, 6, 8], [9, 7, 10],
  [11, 9, 9], [8, 7, 7], [13, 10, 12], [10, 10, 13], [5, 5, 10], [6, 4, 11], [10, 8, 9],
  [12, 10, 11], [9, 11, 12], [13, 12, 9], [7, 5, 11], [5, 6, 10], [4, 4, 7], [8, 7, 8],
  [14, 11, 12], [10, 10, 10], [7, 6, 8], [9, 8, 10], [6, 5, 9], [12, 10, 8], [13, 12, 11],
  [8, 7, 8], [5, 4, 9]
];

const dashboardSources = [
  { label: "微信", color: "primary" },
  { label: "网页链接", color: "secondary" },
  { label: "本地上传", color: "upload" }
];

function dashboardRows() {
  const parts = Object.fromEntries(dashboardDateFormatter.formatToParts(new Date()).map(({ type, value }) => [type, value]));
  const today = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day));
  return dashboardSamples.map(([submitted, completed, minutes], index) => {
    const day = new Date(today - (dashboardSamples.length - 1 - index) * 86400000);
    const shortDate = `${day.getUTCMonth() + 1}/${day.getUTCDate()}`;
    const web = Math.round(submitted * (index % 3 === 0 ? 0.4 : 0.28));
    const upload = Math.floor(submitted / 6);
    return { shortDate, submitted, completed, minutes, sources: [submitted - web - upload, web, upload] };
  });
}

export function mountDashboard(container) {
  const rows = dashboardRows();
  const dashboard = document.createElement("section");
  dashboard.className = "wb-dashboard";
  dashboard.setAttribute("aria-label", "任务看板");
  dashboard.innerHTML = `
    <div class="wb-dashboard-filters">
      <span class="wb-dashboard-period-caption" data-dashboard-date></span>
      <div class="wb-dashboard-period" role="group" aria-label="统计周期">
        <button type="button" data-dashboard-period="7" aria-pressed="true">近 7 天</button>
        <button type="button" data-dashboard-period="30" aria-pressed="false">近 30 天</button>
      </div>
    </div>
    <div class="wb-dashboard-kpis" data-dashboard-kpis></div>
    <div class="wb-dashboard-grid">
      <section class="wb-dashboard-card wb-dashboard-trend" aria-labelledby="wb-dashboard-trend-title">
        <div class="wb-dashboard-card-head">
          <div>
            <h2 id="wb-dashboard-trend-title">任务趋势</h2>
            <p>按日查看投递和处理量</p>
          </div>
          <div class="wb-dashboard-legend" aria-label="图例">
            <span><i class="wb-dashboard-key primary"></i>新投递</span>
            <span><i class="wb-dashboard-key secondary"></i>已完成</span>
          </div>
        </div>
        <div class="wb-dashboard-plot" aria-label="每日任务量图表">
          <canvas aria-hidden="true"></canvas>
          <div class="wb-dashboard-plot-targets" role="group" aria-label="查看每天的任务量"></div>
          <div class="wb-dashboard-tooltip" aria-hidden="true" hidden></div>
        </div>
      </section>
      <section class="wb-dashboard-card wb-dashboard-breakdown" aria-labelledby="wb-dashboard-breakdown-title">
        <div class="wb-dashboard-card-head">
          <div>
            <h2 id="wb-dashboard-breakdown-title">投递来源</h2>
            <p>各入口收到的任务</p>
          </div>
        </div>
        <div class="wb-dashboard-source-total" data-dashboard-total></div>
        <div class="wb-dashboard-source-stack" data-dashboard-stack aria-hidden="true"></div>
        <ul class="wb-dashboard-sources" data-dashboard-sources></ul>
      </section>
    </div>`;
  container.replaceChildren(dashboard);

  const plot = dashboard.querySelector(".wb-dashboard-plot");
  const canvas = plot.querySelector("canvas");
  const context = canvas.getContext("2d");
  const targets = plot.querySelector(".wb-dashboard-plot-targets");
  const tooltip = plot.querySelector(".wb-dashboard-tooltip");
  let visibleRows = [];
  let activePoint = -1;
  let pinnedPoint = -1;

  function drawTrend() {
    const width = plot.clientWidth;
    const height = plot.clientHeight;
    if (!width || !height || !visibleRows.length || !context) return;
    const scale = window.devicePixelRatio || 1;
    canvas.width = Math.round(width * scale);
    canvas.height = Math.round(height * scale);
    context.setTransform(scale, 0, 0, scale, 0, 0);

    const style = getComputedStyle(plot);
    const primary = style.getPropertyValue("--wb-dashboard-primary").trim();
    const secondary = style.getPropertyValue("--wb-dashboard-secondary").trim();
    const gridColor = style.color;
    const muted = getComputedStyle(dashboard.querySelector(".wb-dashboard-period-caption")).color;
    const fill = style.getPropertyValue("--wb-dashboard-fill").trim();
    const left = 28;
    const right = width - 13;
    const top = 14;
    const bottom = height - 32;
    const slot = (right - left) / visibleRows.length;
    const topValue = Math.ceil(Math.max(...visibleRows.map(row => Math.max(row.submitted, row.completed))) / 4) * 4;
    const x = index => left + slot * (index + 0.5);
    const y = value => bottom - (bottom - top) * value / topValue;

    context.strokeStyle = gridColor;
    context.fillStyle = muted;
    context.font = '11px "Segoe UI", system-ui, sans-serif';
    context.textBaseline = "middle";
    context.textAlign = "right";
    for (let tick = 0; tick <= 4; tick += 1) {
      const value = topValue * tick / 4;
      const axisY = y(value);
      context.beginPath();
      context.moveTo(left, axisY);
      context.lineTo(right, axisY);
      context.stroke();
      context.fillText(String(value), left - 8, axisY);
    }
    context.textAlign = "center";
    const labelCount = Math.min(visibleRows.length, Math.max(3, Math.floor((right - left) / 44)));
    for (let label = 0; label < labelCount; label += 1) {
      const index = Math.round(label * (visibleRows.length - 1) / (labelCount - 1));
      context.fillText(visibleRows[index].shortDate, x(index), bottom + 18);
    }

    function traceSeries(key) {
      visibleRows.forEach((row, index) => {
        if (index === 0) context.moveTo(x(index), y(row[key]));
        else context.lineTo(x(index), y(row[key]));
      });
    }

    const gradient = context.createLinearGradient(0, top, 0, bottom);
    gradient.addColorStop(0, fill);
    gradient.addColorStop(1, "transparent");
    context.fillStyle = gradient;
    context.beginPath();
    traceSeries("submitted");
    context.lineTo(x(visibleRows.length - 1), bottom);
    context.lineTo(x(0), bottom);
    context.closePath();
    context.fill();

    context.lineWidth = 2;
    context.lineJoin = "round";
    context.lineCap = "round";
    for (const [key, color] of [["completed", secondary], ["submitted", primary]]) {
      context.strokeStyle = color;
      context.beginPath();
      traceSeries(key);
      context.stroke();
    }

    const selected = visibleRows[activePoint];
    tooltip.hidden = !selected;
    if (!selected) return;

    context.save();
    context.strokeStyle = muted;
    context.lineWidth = 1;
    context.setLineDash([3, 4]);
    context.beginPath();
    context.moveTo(x(activePoint), top);
    context.lineTo(x(activePoint), bottom);
    context.stroke();
    context.restore();
    for (const [key, color] of [["completed", secondary], ["submitted", primary]]) {
      context.fillStyle = color;
      context.beginPath();
      context.arc(x(activePoint), y(selected[key]), 4, 0, Math.PI * 2);
      context.fill();
    }

    tooltip.innerHTML = `<strong>${selected.shortDate}</strong><span>新投递 <b>${selected.submitted}</b></span><span>已完成 <b>${selected.completed}</b></span>`;
    const preferred = x(activePoint) - tooltip.offsetWidth / 2;
    tooltip.style.left = `${Math.max(0, Math.min(preferred, width - tooltip.offsetWidth))}px`;
  }

  function selectPoint(index) {
    activePoint = index;
    drawTrend();
  }

  function showPeriod(days) {
    visibleRows = rows.slice(-days);
    activePoint = -1;
    pinnedPoint = -1;
    dashboard.querySelectorAll("[data-dashboard-period]").forEach(button => {
      button.setAttribute("aria-pressed", Number(button.dataset.dashboardPeriod) === days);
    });

    const first = visibleRows[0].shortDate;
    const last = visibleRows.at(-1).shortDate;
    dashboard.querySelector("[data-dashboard-date]").textContent = `${first} – ${last} · 北京时间`;
    const submitted = visibleRows.reduce((sum, row) => sum + row.submitted, 0);
    const completed = visibleRows.reduce((sum, row) => sum + row.completed, 0);
    const averageMinutes = Math.round(visibleRows.reduce((sum, row) => sum + row.minutes * row.completed, 0) / completed);
    const peak = Math.max(...visibleRows.map(row => row.completed));
    const cards = [
      { label: "新投递", value: submitted, unit: "项", caption: "来自所有入口", key: "submitted" },
      { label: "已完成", value: completed, unit: "项", caption: "已生成结果", key: "completed" },
      { label: "单日完成峰值", value: peak, unit: "项", caption: `出现在 ${visibleRows.find(row => row.completed === peak).shortDate}`, key: "completed" },
      { label: "平均处理时长", value: averageMinutes, unit: "分钟", caption: "按已完成任务计算", key: "minutes" }
    ];

    dashboard.querySelector("[data-dashboard-kpis]").innerHTML = cards.map(({ label, value, unit, caption, key }) => {
      const bars = visibleRows.slice(-7).map(row => `<i style="--level:${row[key] * 6 + 10}%"></i>`).join("");
      return `<section class="wb-dashboard-card wb-dashboard-kpi">
        <h2>${label}</h2><p class="wb-dashboard-value">${value}<small>${unit}</small></p>
        <p class="wb-dashboard-card-caption">${caption}</p><span class="wb-dashboard-spark" aria-hidden="true">${bars}</span>
      </section>`;
    }).join("");

    const sources = dashboardSources.map((source, index) => {
      const count = visibleRows.reduce((sum, row) => sum + row.sources[index], 0);
      return { ...source, count, percentage: Math.round(count / submitted * 100) };
    });
    dashboard.querySelector("[data-dashboard-total]").innerHTML = `<strong>${submitted}</strong><span>项投递</span>`;
    dashboard.querySelector("[data-dashboard-stack]").innerHTML = sources.map(({ color, count }) =>
      `<i class="${color}" style="flex-grow:${count}"></i>`).join("");
    dashboard.querySelector("[data-dashboard-sources]").innerHTML = sources.map(({ label, color, count, percentage }) =>
      `<li><span><i class="wb-dashboard-key ${color}"></i>${label}</span><strong>${count}</strong><small>${percentage}%</small></li>`).join("");

    targets.innerHTML = visibleRows.map(({ shortDate, submitted, completed }, index) =>
      `<button type="button" tabindex="${index === visibleRows.length - 1 ? 0 : -1}" data-dashboard-index="${index}" aria-label="${shortDate}，新投递 ${submitted} 项，已完成 ${completed} 项"></button>`).join("");
    drawTrend();
  }

  targets.addEventListener("pointerover", event => {
    const button = event.target.closest("[data-dashboard-index]");
    if (button) selectPoint(Number(button.dataset.dashboardIndex));
  });
  targets.addEventListener("pointerleave", () => selectPoint(pinnedPoint));
  targets.addEventListener("focusin", event => {
    const previous = targets.querySelector('[tabindex="0"]');
    if (previous) previous.tabIndex = -1;
    event.target.tabIndex = 0;
    selectPoint(Number(event.target.dataset.dashboardIndex));
  });
  targets.addEventListener("focusout", event => {
    if (!targets.contains(event.relatedTarget)) selectPoint(pinnedPoint);
  });
  targets.addEventListener("keydown", event => {
    if (!["ArrowLeft", "ArrowRight"].includes(event.key)) return;
    event.preventDefault();
    const index = Number(event.target.dataset.dashboardIndex);
    const step = event.key === "ArrowRight" ? 1 : -1;
    targets.children[index + step]?.focus();
  });
  targets.addEventListener("click", event => {
    const button = event.target.closest("[data-dashboard-index]");
    if (!button) return;
    const index = Number(button.dataset.dashboardIndex);
    pinnedPoint = index === pinnedPoint ? -1 : index;
    selectPoint(pinnedPoint);
  });
  dashboard.querySelectorAll("[data-dashboard-period]").forEach(button => {
    button.addEventListener("click", () => showPeriod(Number(button.dataset.dashboardPeriod)));
  });

  showPeriod(7);
  const resize = new ResizeObserver(drawTrend);
  resize.observe(plot);
  const theme = new MutationObserver(drawTrend);
  theme.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "data-variant"] });
  return () => {
    resize.disconnect();
    theme.disconnect();
  };
}
