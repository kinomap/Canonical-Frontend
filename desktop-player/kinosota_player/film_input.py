"""0.4.12: the viewer's input to the film core. It never blocks the UI thread.

The UI thread is also the render thread of the film (cinema.CinemaView.paintGL), and mpv's video output waits up to 200 ms
for it to take the queued frame. A synchronous ``mpv_command`` waits for mpv's core in turn, and the core may itself be waiting
for the video output (it did on the first pointer move after a second of rest, to show its cursor): both sides stood still until
the 200 ms ran out, which the viewer saw as a freeze on every entry of the pointer. So pointer, buttons, keys and wheel
all go through ``mpv_command_async``. mpv runs asynchronous commands of a client in the order they were sent.

Pointer positions are coalesced: only the newest one matters. At most one is on its way to the core and at most one is sent
per ``MOVE_INTERVAL_MS``; the last position is always delivered, and always before a button, key or wheel command.
"""
from __future__ import annotations

import logging

from PySide6.QtCore import QObject, Qt, QTimer

from . import libmpv

log = logging.getLogger(__name__)

MOVE_INTERVAL_MS = 30   # osc.lua redraws at most every 30 ms (tick_delay): more positions than that are never seen.
MOVE_REPLY = 1          # reply_userdata of a pointer position; everything else is sent with 0.


class FilmInput(QObject):
    """Ordered, non-blocking commands to one film core (``bind``)."""

    def __init__(self, parent=None):
        super().__init__(parent)
        self._player = None
        self._position = None   # The newest position mpv has not been given yet.
        self._moves_out = 0     # Positions sent and not answered (EVENT_COMMAND_REPLY).
        self._interval = QTimer(self)
        self._interval.setTimerType(Qt.TimerType.PreciseTimer)
        self._interval.setSingleShot(True)
        self._interval.setInterval(MOVE_INTERVAL_MS)
        self._interval.timeout.connect(self._send_when_free)

    def bind(self, player):
        """The core that gets the input (None: the film is closed). Nothing pending crosses over to another core."""
        self._player, self._position, self._moves_out = player, None, 0
        self._interval.stop()

    def move(self, x, y):
        self._position = (int(x), int(y))
        self._send_when_free()

    def send(self, *args):
        """A button, key or wheel command: the core sees the newest pointer position first."""
        if self._position is not None:
            self._send_position()
        self._send(args, 0)

    def replied(self, reply):
        """EVENT_COMMAND_REPLY of the bound core."""
        if reply == MOVE_REPLY and self._moves_out:
            self._moves_out -= 1
            self._send_when_free()

    def _send_when_free(self):
        if self._position is not None and not self._moves_out and not self._interval.isActive():
            self._send_position()

    def _send_position(self):
        position, self._position = self._position, None
        self._interval.start()
        if self._send(('mouse', *position), MOVE_REPLY):
            self._moves_out += 1

    def _send(self, args, reply):
        """True when the core will answer with EVENT_COMMAND_REPLY."""
        player = self._player
        if player is None:
            return False
        queue = getattr(player, 'command_async', None)
        try:
            if queue is None:  # A core without asynchronous commands (test doubles).
                player.command(*args)
                return False
            queue(*args, reply=reply)
            return True
        except libmpv.MpvError as error:
            log.info('Film input %s was not accepted: %s', args[0], error)
            return False
