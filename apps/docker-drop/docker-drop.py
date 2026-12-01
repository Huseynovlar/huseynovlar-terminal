#!/usr/bin/env python3
"""Huseynovlar Docker Drop — Lightweight Native Linux Client for MT5 Containers (Section 9.2).

- Strict IBM Plex institutional UI (Tkinter built-in, zero heavy runtime dependencies).
- Connects to `/ws/docker-drop` over private Docker network `huseynovlar_webhooks` using isolated Drop Token (`0600`).
- Tab 1 (Файлы): Auto-downloads incoming files to `~/_inbox` with SHA-256 verification (never overwrites MQL5 folders),
  with `Открыть папку _inbox` and `Удалить` actions.
- Tab 2 (Тексты / Сниппеты): Instant cards with 1-click X11 clipboard Copy, Eye mask toggle, live TTL countdown,
  `Очистить всё`, and instant server-driven `drop.purge` wipe.
"""
from __future__ import annotations

import base64
import hashlib
import json
import os
import stat
import subprocess
import threading
import time
import tkinter as tk
from pathlib import Path
from tkinter import messagebox, simpledialog, ttk

CONFIG_PATH = Path.home() / ".config" / "huseynovlar-docker-drop" / "config.json"
INBOX_DIR = Path.home() / "_inbox"
DEFAULT_WS_URL = os.environ.get("DOCKER_DROP_WS_URL", "ws://terminal-backend:8000/api/v1/ws/docker-drop")


def load_token() -> str:
    if CONFIG_PATH.is_file():
        try:
            data = json.loads(CONFIG_PATH.read_text(encoding="utf-8"))
            return str(data.get("drop_token") or "").strip()
        except Exception:
            return ""
    return os.environ.get("DOCKER_DROP_TOKEN", "").strip()


def save_token(token: str) -> None:
    CONFIG_PATH.parent.mkdir(parents=True, exist_ok=True)
    CONFIG_PATH.write_text(json.dumps({"drop_token": token.strip()}), encoding="utf-8")
    os.chmod(CONFIG_PATH, stat.S_IRUSR | stat.S_IWUSR)


def copy_x11(text: str, root: tk.Tk) -> None:
    root.clipboard_clear()
    root.clipboard_append(text)
    root.update()
    for cmd in (["xclip", "-selection", "clipboard"], ["xsel", "--clipboard", "--input"]):
        try:
            subprocess.run(cmd, input=text.encode("utf-8"), check=True, timeout=2)
            return
        except Exception:
            continue


class DockerDropApp:
    def __init__(self, root: tk.Tk) -> None:
        self.root = root
        self.root.title("Huseynovlar Docker Drop")
        self.root.geometry("680x500")
        self.root.configure(bg="#0B0E14")
        INBOX_DIR.mkdir(parents=True, exist_ok=True)

        self.token = load_token()
        self.snippets: list[dict] = []
        self.revealed_ids: set[str] = set()
        self.status_var = tk.StringVar(value="Подключение…")

        self._build_ui()
        if not self.token:
            self._prompt_token()
        self._start_ws_thread()
        self._tick_ttl()

    def _build_ui(self) -> None:
        style = ttk.Style()
        style.theme_use("clam")
        style.configure("TNotebook", background="#0B0E14", borderwidth=0)
        style.configure("TNotebook.Tab", background="#11161F", foreground="#E2E8F0", padding=[12, 6])
        style.map("TNotebook.Tab", background=[("selected", "#1E2634")])

        top = tk.Frame(self.root, bg="#11161F", height=42, highlightbackground="#1E2634", highlightthickness=1)
        top.pack(fill="x")
        tk.Label(top, text="HUSEYNOVLAR DOCKER DROP", bg="#11161F", fg="#F8FAFC", font=("IBM Plex Sans", 11, "bold")).pack(
            side="left", padx=12, pady=8
        )
        tk.Label(top, textvariable=self.status_var, bg="#11161F", fg="#10B981", font=("IBM Plex Mono", 9)).pack(
            side="left", padx=8
        )
        tk.Button(
            top, text="Drop Token", command=self._prompt_token, bg="#171E2B", fg="#E2E8F0", relief="flat", padx=8, pady=3
        ).pack(side="right", padx=8, pady=6)

        nb = ttk.Notebook(self.root)
        nb.pack(fill="both", expand=True, padx=6, pady=6)

        # Tab 1: Files (_inbox)
        self.files_frame = tk.Frame(nb, bg="#11161F")
        nb.add(self.files_frame, text="Файлы (_inbox)")
        fbar = tk.Frame(self.files_frame, bg="#11161F")
        fbar.pack(fill="x", padx=8, pady=6)
        tk.Button(
            fbar,
            text="Открыть папку _inbox",
            command=self._open_inbox,
            bg="#2563EB",
            fg="#FFFFFF",
            relief="flat",
            padx=10,
            pady=4,
        ).pack(side="left")
        tk.Button(
            fbar,
            text="Удалить выбранный",
            command=self._delete_selected_file,
            bg="#1E2634",
            fg="#F43F5E",
            relief="flat",
            padx=10,
            pady=4,
        ).pack(side="left", padx=8)

        self.files_list = tk.Listbox(
            self.files_frame, bg="#0B0E14", fg="#F8FAFC", font=("IBM Plex Mono", 10), selectbackground="#1E2634", relief="flat"
        )
        self.files_list.pack(fill="both", expand=True, padx=8, pady=(0, 8))
        self._refresh_files()

        # Tab 2: Snippets
        self.snippets_frame = tk.Frame(nb, bg="#11161F")
        nb.add(self.snippets_frame, text="Тексты (Сниппеты)")
        sbar = tk.Frame(self.snippets_frame, bg="#11161F")
        sbar.pack(fill="x", padx=8, pady=6)
        tk.Button(
            sbar,
            text="Очистить всё",
            command=self._clear_snippets,
            bg="#1E2634",
            fg="#F43F5E",
            relief="flat",
            padx=10,
            pady=4,
        ).pack(side="right")

        self.snippets_container = tk.Frame(self.snippets_frame, bg="#0B0E14")
        self.snippets_container.pack(fill="both", expand=True, padx=8, pady=(0, 8))

    def _prompt_token(self) -> None:
        tok = simpledialog.askstring("Drop Token", "Введите Drop Token контейнера (htd_...):", show="*", parent=self.root)
        if tok and tok.strip().startswith("htd_"):
            self.token = tok.strip()
            save_token(self.token)
            self.status_var.set("Токен сохранён (0600)")

    def _open_inbox(self) -> None:
        subprocess.Popen(["xdg-open", str(INBOX_DIR)])

    def _refresh_files(self) -> None:
        self.files_list.delete(0, tk.END)
        for p in sorted(INBOX_DIR.iterdir(), key=lambda x: x.stat().st_mtime, reverse=True):
            if p.is_file():
                sz = p.stat().st_size / 1024
                self.files_list.insert(tk.END, f"{p.name}   ({sz:.1f} KB)")

    def _delete_selected_file(self) -> None:
        sel = self.files_list.curselection()
        if not sel:
            return
        label = self.files_list.get(sel[0])
        fname = label.split("   (")[0]
        target = INBOX_DIR / fname
        if target.is_file():
            target.unlink(missing_ok=True)
            self._refresh_files()

    def _clear_snippets(self) -> None:
        self.snippets.clear()
        self.revealed_ids.clear()
        self._render_snippets()

    def _render_snippets(self) -> None:
        for w in self.snippets_container.winfo_children():
            w.destroy()
        now = time.time()
        self.snippets = [s for s in self.snippets if s.get("expires_at_ts", 0) > now]
        if not self.snippets:
            tk.Label(
                self.snippets_container,
                text="Нет активных сниппетов. Отправьте текст из Huseynovlar Terminal.",
                bg="#0B0E14",
                fg="#64748B",
                font=("IBM Plex Sans", 10),
            ).pack(pady=24)
            return
        for s in self.snippets:
            sid = s.get("id", "")
            rem = max(0, int(s.get("expires_at_ts", 0) - now))
            mm, ss = divmod(rem, 60)
            card = tk.Frame(self.snippets_container, bg="#11161F", highlightbackground="#1E2634", highlightthickness=1)
            card.pack(fill="x", pady=4, padx=4)
            hdr = tk.Frame(card, bg="#11161F")
            hdr.pack(fill="x", padx=8, pady=(6, 2))
            tk.Label(hdr, text=s.get("label", "Snippet"), bg="#11161F", fg="#F8FAFC", font=("IBM Plex Sans", 10, "bold")).pack(
                side="left"
            )
            tk.Label(hdr, text=f"TTL {mm:02d}:{ss:02d}", bg="#11161F", fg="#F59E0B", font=("IBM Plex Mono", 9)).pack(
                side="right"
            )
            masked = bool(s.get("is_secret")) and sid not in self.revealed_ids
            body_text = "••••••••••••••••" if masked else str(s.get("content", ""))
            tk.Label(
                card, text=body_text[:280], bg="#0B0E14", fg="#CBD5E1", font=("IBM Plex Mono", 9), anchor="w", justify="left"
            ).pack(fill="x", padx=8, pady=4)
            btns = tk.Frame(card, bg="#11161F")
            btns.pack(fill="x", padx=8, pady=(0, 6))
            tk.Button(
                btns,
                text="Копировать",
                command=lambda txt=str(s.get("content", "")): copy_x11(txt, self.root),
                bg="#2563EB",
                fg="#FFFFFF",
                relief="flat",
                padx=8,
                pady=2,
            ).pack(side="left")
            if s.get("is_secret"):
                tk.Button(
                    btns,
                    text="Показать" if masked else "Скрыть",
                    command=lambda _id=sid: self._toggle_reveal(_id),
                    bg="#1E2634",
                    fg="#E2E8F0",
                    relief="flat",
                    padx=8,
                    pady=2,
                ).pack(side="left", padx=6)

    def _toggle_reveal(self, sid: str) -> None:
        if sid in self.revealed_ids:
            self.revealed_ids.remove(sid)
        else:
            self.revealed_ids.add(sid)
        self._render_snippets()

    def _tick_ttl(self) -> None:
        self._render_snippets()
        self.root.after(1000, self._tick_ttl)

    def _handle_incoming(self, msg: dict) -> None:
        mtype = msg.get("type")
        if mtype == "drop.file":
            d = msg.get("data") or {}
            fname = Path(str(d.get("filename") or "file.dat")).name
            raw = base64.b64decode(d.get("content_b64") or "")
            expected_sha = str(d.get("sha256") or "")
            actual_sha = hashlib.sha256(raw).hexdigest()
            if expected_sha and actual_sha != expected_sha:
                messagebox.showerror("SHA-256 Error", f"Контрольная сумма файла {fname} не совпала!")
                return
            (INBOX_DIR / fname).write_bytes(raw)
            self.root.after(0, self._refresh_files)
        elif mtype == "drop.snippet":
            d = msg.get("data") or {}
            self.snippets.insert(0, d)
            self.root.after(0, self._render_snippets)
        elif mtype == "drop.purge":
            self.root.after(0, self._clear_snippets)

    def _start_ws_thread(self) -> None:
        def _worker() -> None:
            try:
                import websockets.sync.client as ws_client
            except ImportError:
                self.root.after(0, lambda: self.status_var.set("Установите: pip install websockets"))
                return
            while True:
                if not self.token:
                    time.sleep(2)
                    continue
                url = f"{DEFAULT_WS_URL}?token={self.token}"
                try:
                    with ws_client.connect(url, open_timeout=10) as conn:
                        self.root.after(0, lambda: self.status_var.set("Drop: Подключён"))
                        for raw_msg in conn:
                            try:
                                self._handle_incoming(json.loads(raw_msg))
                            except Exception:
                                continue
                except Exception:
                    self.root.after(0, lambda: self.status_var.set("Офлайн · Переподключение…"))
                    time.sleep(3)

        threading.Thread(target=_worker, daemon=True).start()


if __name__ == "__main__":
    app_root = tk.Tk()
    DockerDropApp(app_root)
    app_root.mainloop()
