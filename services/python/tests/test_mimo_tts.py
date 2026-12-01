"""#468 MiMo 在线 TTS 适配器单测：成功解码、错误分类、有限重试、参考音限制、路由参数校验。"""

import base64
import io
import json
import tempfile
import unittest
import wave
from pathlib import Path
from unittest.mock import patch
from urllib.error import HTTPError, URLError

from app import mimo_tts
from app.mimo_tts import MimoTtsError, build_reference_data_uri, chat_completions_url, synthesize


def wav_bytes(seconds: float = 0.1, rate: int = 24_000) -> bytes:
    buffer = io.BytesIO()
    with wave.open(buffer, 'wb') as handle:
        handle.setnchannels(1)
        handle.setsampwidth(2)
        handle.setframerate(rate)
        handle.writeframes(b'\x00\x00' * int(rate * seconds))
    return buffer.getvalue()


def success_payload(text: str = '测试') -> bytes:
    audio = base64.b64encode(wav_bytes()).decode('ascii')
    return json.dumps({
        'id': 'req-1',
        'model': 'mimo-v2.5-tts-voiceclone',
        'choices': [{'finish_reason': 'stop', 'index': 0, 'message': {'role': 'assistant', 'content': '', 'audio': {'data': audio}}}],
        'usage': {'prompt_tokens': 1, 'completion_tokens': 2, 'total_tokens': 3},
    }).encode()


class FakeResponse:
    def __init__(self, payload: bytes):
        self.payload = payload

    def read(self):
        return self.payload

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False


class FakeOpener:
    def __init__(self, responses):
        self.responses = list(responses)
        self.requests = []

    def open(self, request, timeout=None):
        self.requests.append(request)
        item = self.responses.pop(0)
        if isinstance(item, Exception):
            raise item
        return FakeResponse(item)


class MimoAdapterTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.dir = Path(self.temp.name)
        self.reference = self.dir / 'reference.wav'
        self.reference.write_bytes(wav_bytes(0.2))
        self.output = self.dir / 'out.wav'
        patcher = patch.object(mimo_tts, 'RETRY_BACKOFF_SECONDS', (0, 0))
        patcher.start()
        self.addCleanup(patcher.stop)

    def tearDown(self):
        self.temp.cleanup()

    def synthesize(self, opener, text='你好'):
        return synthesize(
            base_url='https://api.xiaomimimo.com/v1',
            api_key='sk-test-secret',
            text=text,
            reference_audio=self.reference,
            output=self.output,
            opener=opener,
        )

    def test_base_url_never_doubles_v1(self):
        self.assertEqual(chat_completions_url('https://api.xiaomimimo.com/v1'), 'https://api.xiaomimimo.com/v1/chat/completions')
        self.assertEqual(chat_completions_url('https://api.xiaomimimo.com/v1/'), 'https://api.xiaomimimo.com/v1/chat/completions')
        self.assertEqual(chat_completions_url('https://api.xiaomimimo.com'), 'https://api.xiaomimimo.com/v1/chat/completions')
        self.assertNotIn('/v1/v1', chat_completions_url('https://api.xiaomimimo.com/v1'))

    def test_reference_data_uri_prefix_and_size_limit(self):
        uri = build_reference_data_uri(self.reference)
        self.assertTrue(uri.startswith('data:audio/wav;base64,'))
        self.assertEqual(base64.b64decode(uri.split(',', 1)[1]), self.reference.read_bytes())

        mp3 = self.dir / 'voice.mp3'
        mp3.write_bytes(b'ID3' + b'\x00' * 16)
        self.assertTrue(build_reference_data_uri(mp3).startswith('data:audio/mpeg;base64,'))

        huge = self.dir / 'huge.wav'
        huge.write_bytes(b'\x00' * (7_900_000))
        with self.assertRaises(MimoTtsError) as ctx:
            build_reference_data_uri(huge)
        self.assertEqual(ctx.exception.code, 'mimo_reference_too_large')

    def test_success_writes_wav_and_uses_official_contract(self):
        opener = FakeOpener([success_payload()])
        result = self.synthesize(opener)
        self.assertEqual(result['provider'], 'mimo')
        self.assertAlmostEqual(result['duration'], 0.1, places=2)
        self.assertTrue(self.output.is_file())
        self.assertEqual(self.output.read_bytes()[:4], b'RIFF')
        self.assertEqual(len(opener.requests), 1)
        request = opener.requests[0]
        self.assertEqual(request.full_url, 'https://api.xiaomimimo.com/v1/chat/completions')
        self.assertEqual(request.get_header('Api-key'), 'sk-test-secret')
        body = json.loads(request.data.decode())
        self.assertEqual(body['model'], 'mimo-v2.5-tts-voiceclone')
        self.assertEqual(body['messages'][1], {'role': 'assistant', 'content': '你好'})
        self.assertEqual(body['audio']['format'], 'wav')
        self.assertTrue(body['audio']['voice'].startswith('data:audio/wav;base64,'))

    def test_401_is_credential_error_without_retry_and_no_key_leak(self):
        opener = FakeOpener([HTTPError('https://x/v1/chat/completions', 401, 'unauthorized', None, None)])
        with self.assertRaises(MimoTtsError) as ctx:
            self.synthesize(opener)
        error = ctx.exception
        self.assertEqual(error.code, 'mimo_credential')
        self.assertNotIn('sk-test-secret', str(error))
        self.assertEqual(len(opener.requests), 1, '401 不重试')

    def test_429_retries_then_succeeds(self):
        rate_limited = HTTPError('https://x/v1/chat/completions', 429, 'too many', None, None)
        opener = FakeOpener([rate_limited, rate_limited, success_payload()])
        result = self.synthesize(opener)
        self.assertEqual(result['provider'], 'mimo')
        self.assertEqual(len(opener.requests), 3, '首次 + 2 次重试')

    def test_429_exhausts_retry_budget(self):
        rate_limited = HTTPError('https://x/v1/chat/completions', 429, 'too many', None, None)
        opener = FakeOpener([rate_limited, rate_limited, rate_limited])
        with self.assertRaises(MimoTtsError) as ctx:
            self.synthesize(opener)
        self.assertEqual(ctx.exception.code, 'mimo_rate_limit')
        self.assertEqual(len(opener.requests), 3)

    def test_network_timeout_maps_to_timeout_after_retries(self):
        opener = FakeOpener([URLError(TimeoutError()), URLError(TimeoutError()), URLError(TimeoutError())])
        with self.assertRaises(MimoTtsError) as ctx:
            self.synthesize(opener)
        self.assertEqual(ctx.exception.code, 'mimo_timeout')
        self.assertEqual(len(opener.requests), 3)

    def test_corrupted_audio_is_rejected_and_not_left_on_disk(self):
        payload = json.dumps({'choices': [{'finish_reason': 'stop', 'message': {'audio': {'data': base64.b64encode(b'not-a-wav').decode()}}}]}).encode()
        opener = FakeOpener([payload])
        with self.assertRaises(MimoTtsError) as ctx:
            self.synthesize(opener)
        self.assertEqual(ctx.exception.code, 'mimo_invalid_audio')
        self.assertFalse(self.output.exists())

    def test_content_filter_is_a_business_error(self):
        payload = json.dumps({'choices': [{'finish_reason': 'content_filter', 'message': {'content': ''}}]}).encode()
        with self.assertRaises(MimoTtsError) as ctx:
            self.synthesize(FakeOpener([payload]))
        self.assertEqual(ctx.exception.code, 'mimo_content_rejected')

    def test_missing_key_or_reference_is_config_error(self):
        with self.assertRaises(MimoTtsError) as ctx:
            synthesize(base_url='https://api.xiaomimimo.com/v1', api_key='  ', text='x', reference_audio=self.reference, output=self.output, opener=FakeOpener([]))
        self.assertEqual(ctx.exception.code, 'mimo_config')
        with self.assertRaises(MimoTtsError) as ctx:
            synthesize(base_url='https://api.xiaomimimo.com/v1', api_key='k', text='x', reference_audio=self.dir / 'missing.wav', output=self.output, opener=FakeOpener([]))
        self.assertEqual(ctx.exception.code, 'mimo_reference')

    def test_bad_json_is_reported_without_body_echo(self):
        with self.assertRaises(MimoTtsError) as ctx:
            self.synthesize(FakeOpener([b'<html>gateway error</html>']))
        self.assertEqual(ctx.exception.code, 'mimo_bad_response')
        self.assertNotIn('gateway', str(ctx.exception))


class MimoRouteValidationTests(unittest.TestCase):
    def setUp(self):
        from fastapi.testclient import TestClient
        from app.main import app
        self.client = TestClient(app)

    def test_unknown_provider_is_rejected(self):
        response = self.client.post('/synthesize', data={'text': 'x', 'voice_id': 'v', 'provider': 'cloud'})
        self.assertEqual(response.status_code, 400)
        self.assertIn('provider', response.json()['detail'])

    def test_mimo_requires_base_url_and_key_without_calling_out(self):
        missing_base = self.client.post('/synthesize', data={'text': 'x', 'voice_id': '我的声音', 'provider': 'mimo'})
        self.assertEqual(missing_base.status_code, 400)
        self.assertIn('Base URL', missing_base.json()['detail'])
        missing_key = self.client.post('/synthesize', data={'text': 'x', 'voice_id': '我的声音', 'provider': 'mimo', 'mimo_base_url': 'https://api.xiaomimimo.com/v1'})
        self.assertEqual(missing_key.status_code, 400)
        self.assertIn('API Key', missing_key.json()['detail'])

    def test_mimo_success_returns_original_fields(self):
        voice_dir = Path(__file__).resolve().parents[1] / 'app'
        repository = voice_dir.parents[2]
        reference = repository / 'data' / 'voices' / '我的声音' / 'reference.m4a'
        if not reference.is_file():
            self.skipTest('本机没有「我的声音」参考音')
        with patch('app.mimo_tts.synthesize', return_value={
            'audioPath': str(reference.parent / 'out.wav'), 'filename': 'out.wav', 'duration': 1.0,
            'warnings': [], 'provider': 'mimo', 'model': 'mimo-v2.5-tts-voiceclone', 'requestId': 'r', 'usage': None,
        }) as mocked:
            response = self.client.post('/synthesize', data={
                'text': '你好', 'voice_id': '我的声音', 'provider': 'mimo',
                'mimo_base_url': 'https://api.xiaomimimo.com/v1', 'mimo_api_key': 'sk-test',
            })
        self.assertEqual(response.status_code, 200, response.text)
        body = response.json()
        self.assertEqual(body['audioPath'], str(reference.parent / 'out.wav'))
        self.assertEqual(body['duration'], 1.0)
        self.assertEqual(body['provider'], 'mimo')
        self.assertTrue(body['warnings'])
        mocked.assert_called_once()
        self.assertEqual(mocked.call_args.kwargs['api_key'], 'sk-test')


if __name__ == '__main__':
    unittest.main()
