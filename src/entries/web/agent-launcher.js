export function openAgent(fresh = false) {
  window.dispatchEvent(new CustomEvent("agent:open", { detail: { fresh } }));
}

function enableAgentLauncher(button) {
  let drag;
  let moved = false;
  let touchTap;
  button.addEventListener("pointerdown", event => {
    if (!event.isPrimary || event.button !== 0) return;
    const { left, top, width, height } = button.getBoundingClientRect();
    drag = { id: event.pointerId, x: event.clientX, y: event.clientY,
      centerX: left + width / 2, centerY: top + height / 2 };
    moved = false;
    touchTap = undefined;
    if (event.pointerType === "mouse") button.setPointerCapture(event.pointerId);
  });
  window.addEventListener("pointermove", event => {
    if (drag?.id !== event.pointerId) return;
    const dx = event.clientX - drag.x;
    const dy = event.clientY - drag.y;
    if (!moved) {
      if (Math.hypot(dx, dy) < 6) return;
      moved = true;
      if (!button.hasPointerCapture(event.pointerId)) button.setPointerCapture(event.pointerId);
      button.classList.add("is-dragging");
    }
    button.style.setProperty("--agent-x", `${drag.centerX + dx}px`);
    button.style.setProperty("--agent-y", `${drag.centerY + dy}px`);
  }, { passive: true });
  function finishDrag(event) {
    if (drag?.id !== event.pointerId) return;
    drag = undefined;
    if (!moved) {
      if (event.type === "pointerup" && event.pointerType === "touch" && button.contains(event.target)) {
        touchTap = { id: event.pointerId, time: event.timeStamp };
        openAgent();
      }
      return;
    }
    const { left, top, width, height } = button.getBoundingClientRect();
    button.style.setProperty("--agent-x", `${left + width / 2}px`);
    button.style.setProperty("--agent-y", `${top + height / 2}px`);
    button.classList.remove("is-dragging");
  }
  window.addEventListener("pointerup", finishDrag);
  window.addEventListener("pointercancel", finishDrag);
  button.addEventListener("click", event => {
    if (event.detail === 0) { openAgent(); return; }
    if (moved || (touchTap && (event.pointerId === touchTap.id ||
        (!event.pointerType && event.timeStamp - touchTap.time < 500)))) return;
    openAgent();
  });
}

document.body.insertAdjacentHTML("beforeend", `
  <button id="agent-launcher" class="agent-launcher" type="button" aria-label="Agent 对话" aria-haspopup="dialog" aria-expanded="false" title="Agent 对话">
    <svg width="32" height="32" viewBox="0 0 32 32" fill="currentColor" aria-hidden="true">
      <path d="M13.5 5.5C15.3 13.7 16.8 15.2 25 17c-8.2 1.8-9.7 3.3-11.5 11.5C11.7 20.3 10.2 18.8 2 17c8.2-1.8 9.7-3.3 11.5-11.5Z" stroke="currentColor" stroke-linejoin="round" stroke-width="1.5"/>
      <path d="M24 1c.9 4.5 1.5 5.1 6 6-4.5.9-5.1 1.5-6 6-.9-4.5-1.5-5.1-6-6 4.5-.9 5.1-1.5 6-6Z"/>
    </svg>
  </button>`);
export const agentLauncher = document.getElementById("agent-launcher");
enableAgentLauncher(agentLauncher);
