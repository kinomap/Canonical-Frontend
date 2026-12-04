"""0.4.4: one audio-label contract for every client, a continuous film buffer, ES5 TV Lite."""
import json
from pathlib import Path
import re
import shutil
import subprocess

import pytest

from kinosota_player import __version__, cinema
from kinosota_player.torrents import clean_track_label

ROOT = Path(__file__).resolve().parents[2]
CONTRACT = json.loads((ROOT / 'contracts' / 'audio-track-labels.json').read_text(encoding='utf-8'))
TV_LITE = ROOT / 'desktop-player' / 'kinosota_player' / 'assets' / 'tv_lite' / 'tv-lite.js'


def test_version_is_044():
    assert __version__ == '0.4.4'


@pytest.mark.parametrize('case', CONTRACT['cases'], ids=lambda c: f"{c['title'] or '-'}|{c['language']}")
def test_player_audio_label_follows_the_shared_contract(case):
    assert clean_track_label(case['title'], case['language'], case['index']) == case['label']


@pytest.mark.skipif(shutil.which('node') is None, reason='node is required for the TV Lite contract')
def test_tv_lite_audio_label_follows_the_shared_contract():
    script = r"""
    var fs = require('fs');
    var src = fs.readFileSync(process.argv[1], 'utf8');
    var i = src.indexOf('    function cleanTrackTitle(');
    var j = src.indexOf('\n    }\n', i) + 6;
    var f = new Function(src.slice(i, j) + '; return cleanTrackTitle;')();
    var cases = JSON.parse(fs.readFileSync(process.argv[2], 'utf8')).cases;
    console.log(JSON.stringify(cases.map(function (c) { return f(c.title, c.language, c.index); })));
    """
    out = subprocess.run(['node', '-e', script, str(TV_LITE), str(ROOT / 'contracts' / 'audio-track-labels.json')],
                         check=True, capture_output=True, text=True).stdout
    assert json.loads(out) == [c['label'] for c in CONTRACT['cases']]


def test_tv_lite_stays_es5_safe_and_shows_no_codecs_in_audio_menus():
    src = TV_LITE.read_text(encoding='utf-8')
    # WebKit 537 (Orsay / old Tizen): no regex lookbehind, no named groups.
    assert not re.search(r'\(\?<[=!]', src) and '(?<' not in src.replace('(?<=', '').replace('(?<!', '')
    assert 'Дорожка ' not in src and 'orsayCodecOf' not in src and "lang + ' · ' + codec" not in src


def test_film_buffer_keeps_reading_ahead_under_the_intro_and_ad():
    options = dict(cinema.FILM_OPTIONS)
    assert options['demuxer-readahead-secs'] == options['cache-secs'] == '120'
    assert options['demuxer-max-bytes'] == '400MiB' and options['demuxer-max-back-bytes'] == '64MiB'
    assert options['cache'] == 'yes' and options['pause'] == 'yes'
