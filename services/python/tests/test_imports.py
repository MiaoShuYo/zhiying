import io
import asyncio
import os
import shutil
import tempfile
import unittest
import zipfile
from pathlib import Path
from unittest.mock import Mock, patch

from fastapi import HTTPException, UploadFile
from app.main import DATA, WEB_PUBLIC_ASSETS, _ArticleText, _pptx_slide_order, _pptx_slide_text, _validate_public_url, extract_pptx, extract_url, pymupdf

if hasattr(asyncio, "WindowsSelectorEventLoopPolicy"):
    asyncio.set_event_loop_policy(asyncio.WindowsSelectorEventLoopPolicy())


class ImportTests(unittest.TestCase):
    def test_missing_converters_disable_preserve_and_reject_before_extracting(self):
        from app.presentation import presentation_capabilities
        with patch('app.presentation.converters', return_value={'libreoffice': None, 'powerpoint': None}):
            self.assertFalse(presentation_capabilities()['preservePptx'])
            uploaded = UploadFile(filename='sample.pptx', file=io.BytesIO(b''))
            with self.assertRaises(HTTPException) as context:
                asyncio.run(extract_pptx(file=uploaded, projectId='test-no-converters', mode='preserve'))
            self.assertEqual(context.exception.status_code, 422)
            self.assertIn('PowerPoint', context.exception.detail)

    def test_libreoffice_custom_install_path_is_read_from_registry(self):
        # 回归：LibreOffice 装在自定义路径（如 D:\Program Files）时，PATH 和默认 Program Files
        # 都查不到，必须通过注册表 InstallPath 识别；这是本 bug 的根因。
        from app.presentation import converters
        with tempfile.TemporaryDirectory() as directory:
            program = Path(directory) / 'LibreOffice' / 'program'
            program.mkdir(parents=True)
            soffice = program / 'soffice.exe'
            soffice.write_bytes(b'')
            empty = str(Path(directory) / 'empty')

            def registry_values(subkeys):
                return [str(program)] if any(subkey.endswith('InstallPath') for subkey in subkeys) else []

            with patch('app.presentation.shutil.which', return_value=None), \
                    patch.dict(os.environ, {'ProgramFiles': empty, 'ProgramFiles(x86)': empty, 'ProgramW6432': empty, 'LOCALAPPDATA': empty}), \
                    patch('app.presentation._windows_registry_values', side_effect=registry_values):
                found = converters()
            self.assertEqual(str(soffice), found['libreoffice'])

    def test_libreoffice_app_paths_accepts_quoted_executable_path(self):
        # App Paths 的值常带引号（"D:\...\soffice.exe"），探测时必须规范化后再判断是否存在。
        from app.presentation import converters
        with tempfile.TemporaryDirectory() as directory:
            soffice = Path(directory) / 'soffice.exe'
            soffice.write_bytes(b'')
            empty = str(Path(directory) / 'empty')

            def registry_values(subkeys):
                if any('App Paths' in subkey and 'soffice.exe' in subkey for subkey in subkeys):
                    return [f'"{soffice}"']
                return []

            with patch('app.presentation.shutil.which', return_value=None), \
                    patch.dict(os.environ, {'ProgramFiles': empty, 'ProgramFiles(x86)': empty, 'ProgramW6432': empty, 'LOCALAPPDATA': empty}), \
                    patch('app.presentation._windows_registry_values', side_effect=registry_values):
                found = converters()
            self.assertEqual(str(soffice), found['libreoffice'])

    def test_converters_report_no_renderer_when_nothing_is_installed(self):
        from app.presentation import converters
        with tempfile.TemporaryDirectory() as directory:
            empty = str(Path(directory) / 'empty')
            with patch('app.presentation.shutil.which', return_value=None), \
                    patch.dict(os.environ, {'ProgramFiles': empty, 'ProgramFiles(x86)': empty, 'ProgramW6432': empty, 'LOCALAPPDATA': empty}), \
                    patch('app.presentation._windows_registry_values', return_value=[]):
                self.assertEqual({'libreoffice': None, 'powerpoint': None}, converters())

    def test_pptx_render_uses_isolated_profile_and_reports_real_failure(self):
        # 回归：检测到 LibreOffice 但转换失败时，不能报成“未安装”；同时每次转换要用独立 profile，
        # 避免服务进程的 %APPDATA% profile 不可写或并发导入互相锁住。
        from app.main import _render_pptx_pdf
        captured = {}

        def run(command, **kwargs):
            captured['command'] = command
            captured['env'] = kwargs.get('env')
            return Mock(returncode=1, stderr='profile is locked', stdout='')

        with tempfile.TemporaryDirectory() as directory, \
                patch('app.main.converters', return_value={'libreoffice': r'D:\LibreOffice\soffice.exe', 'powerpoint': None}), \
                patch('app.main.subprocess.run', side_effect=run):
            with self.assertRaises(RuntimeError) as context:
                _render_pptx_pdf(Path(directory) / 'sample.pptx', Path(directory))
        message = str(context.exception)
        self.assertIn('检测到演示软件', message)
        self.assertIn('退出码 1', message)
        self.assertIn('profile is locked', message)
        self.assertTrue(any(str(arg).startswith('-env:UserInstallation=file:') for arg in captured['command']))
        self.assertEqual(captured['env']['TEMP'], directory)

    def test_pptx_render_returns_pdf_from_libreoffice(self):
        from app.main import _render_pptx_pdf
        with tempfile.TemporaryDirectory() as directory:
            output = Path(directory)

            def run(command, **kwargs):
                (output / 'sample.pdf').write_bytes(b'%PDF-1.4')
                return Mock(returncode=0, stderr='', stdout='')

            with patch('app.main.converters', return_value={'libreoffice': 'soffice.exe', 'powerpoint': None}), \
                    patch('app.main.subprocess.run', side_effect=run):
                pdf = _render_pptx_pdf(output / 'sample.pptx', output)
        self.assertEqual('sample.pdf', pdf.name)

    def test_pptx_render_keeps_missing_renderer_message(self):
        from app.main import _render_pptx_pdf
        with tempfile.TemporaryDirectory() as directory, \
                patch('app.main.converters', return_value={'libreoffice': None, 'powerpoint': None}):
            with self.assertRaises(RuntimeError) as context:
                _render_pptx_pdf(Path(directory) / 'sample.pptx', Path(directory))
        self.assertIn('PowerPoint', str(context.exception))
        self.assertIn('LibreOffice', str(context.exception))

    def test_article_parser_omits_navigation_and_scripts(self):
        parser = _ArticleText()
        parser.feed("<html><head><title>标题</title></head><body><nav>菜单</nav><h1>正文</h1><p>内容</p><script>bad()</script></body></html>")
        self.assertIn("内容", "".join(parser.parts))
        self.assertNotIn("菜单", "".join(parser.parts))
        self.assertNotIn("bad()", "".join(parser.parts))
        self.assertEqual("标题", " ".join(parser.title))

    def test_url_policy_rejects_private_hosts_and_nonstandard_ports(self):
        with self.assertRaises(ValueError):
            _validate_public_url("http://127.0.0.1/article")
        with self.assertRaises(ValueError):
            _validate_public_url("https://example.com:8443/article")
        with patch("app.main.socket.getaddrinfo", return_value=[(None, None, None, None, ("93.184.216.34", 443))]):
            self.assertEqual("https://example.com/article", _validate_public_url("https://example.com/article"))

    def test_connection_is_pinned_to_the_validated_address(self):
        # #322: a rebinding DNS server answers public first, loopback on the second lookup.
        from app.main import _connect_public
        answers = iter([
            [(None, None, None, None, ("93.184.216.34", 443))],
            [(None, None, None, None, ("127.0.0.1", 443))],
        ])
        with patch("app.main.socket.getaddrinfo", side_effect=lambda *args, **kwargs: next(answers)), \
                patch("app.main.socket.create_connection") as connect:
            _validate_public_url("https://rebind.example/article")
            with self.assertRaises(ValueError):
                _connect_public("rebind.example", 443, 5, None)
            connect.assert_not_called()
        with patch("app.main.socket.getaddrinfo", return_value=[(None, None, None, None, ("93.184.216.34", 443))]), \
                patch("app.main.socket.create_connection") as connect:
            _connect_public("example.com", 443, 5, None)
            connect.assert_called_once_with(("93.184.216.34", 443), 5, None)

    def test_service_rejects_foreign_origins(self):
        # #196: a cross-origin HTML form must not reach the local service.
        from fastapi.testclient import TestClient
        from app.main import app
        client = TestClient(app)
        response = client.post("/synthesize", data={"text": "x", "voice_id": "v"}, headers={"Origin": "https://evil.example"})
        self.assertEqual(403, response.status_code)

    def test_pptx_extraction_reads_text_notes_and_relationship_images(self):
        buffer = io.BytesIO()
        slide_xml = b'''<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:sp><p:txBody><a:p><a:r><a:t>Slide title</a:t></a:r></a:p></p:txBody></p:sp></p:sld>'''
        notes_xml = b'''<p:notes xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:p><a:r><a:t>Speaker notes</a:t></a:r></a:p></p:notes>'''
        rels = b'''<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/image1.png"/></Relationships>'''
        with zipfile.ZipFile(buffer, "w") as archive:
            archive.writestr("ppt/slides/slide1.xml", slide_xml)
            archive.writestr("ppt/slides/_rels/slide1.xml.rels", rels)
            archive.writestr("ppt/notesSlides/notesSlide1.xml", notes_xml)
            archive.writestr("ppt/media/image1.png", b"image-data")
        with zipfile.ZipFile(io.BytesIO(buffer.getvalue())) as archive:
            content, notes, images = _pptx_slide_text(archive, "ppt/slides/slide1.xml", 1)
        self.assertIn("Slide title", content)
        self.assertIn("Speaker notes", notes)
        self.assertEqual([("image1.png", b"image-data")], images)

    def test_pptx_page_order_uses_presentation_relationships(self):
        buffer = io.BytesIO()
        with zipfile.ZipFile(buffer, "w") as archive:
            archive.writestr("ppt/presentation.xml", b'''<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldIdLst><p:sldId r:id="rId2"/><p:sldId r:id="rId1"/></p:sldIdLst></p:presentation>''')
            archive.writestr("ppt/_rels/presentation.xml.rels", b'''<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Target="slides/slide1.xml"/><Relationship Id="rId2" Target="slides/slide2.xml"/></Relationships>''')
            archive.writestr("ppt/slides/slide1.xml", b"<sld/>")
            archive.writestr("ppt/slides/slide2.xml", b"<sld/>")
        with zipfile.ZipFile(io.BytesIO(buffer.getvalue())) as archive:
            self.assertEqual(["ppt/slides/slide2.xml", "ppt/slides/slide1.xml"], _pptx_slide_order(archive))

    def test_pptx_rebuild_endpoint_returns_page_text_and_local_assets(self):
        buffer = io.BytesIO()
        with zipfile.ZipFile(buffer, "w") as archive:
            archive.writestr("ppt/slides/slide1.xml", b'''<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:sp><p:txBody><a:p><a:r><a:t>Overview</a:t></a:r></a:p></p:txBody></p:sp></p:sld>''')
            archive.writestr("ppt/slides/_rels/slide1.xml.rels", b'''<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/image1.png"/></Relationships>''')
            archive.writestr("ppt/notesSlides/notesSlide1.xml", b'''<p:notes xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:p><a:r><a:t>Speaker notes</a:t></a:r></a:p></p:notes>''')
            archive.writestr("ppt/media/image1.png", b"image-data")
        project_id = "test-pptx-rebuild"
        self.addCleanup(shutil.rmtree, DATA / project_id, ignore_errors=True)
        self.addCleanup(shutil.rmtree, WEB_PUBLIC_ASSETS / project_id, ignore_errors=True)
        uploaded = UploadFile(filename="sample.pptx", file=io.BytesIO(buffer.getvalue()))
        payload = asyncio.run(extract_pptx(file=uploaded, projectId=project_id, mode="rebuild"))
        self.assertIn("Overview", payload["text"])
        self.assertIn("Speaker notes", payload["text"])
        self.assertTrue((WEB_PUBLIC_ASSETS / project_id / "assets" / "slide-001-image-01.png").is_file())

    def test_url_endpoint_rejects_loopback(self):
        with self.assertRaises(HTTPException) as context:
            asyncio.run(extract_url({"url": "http://127.0.0.1/article"}))
        self.assertEqual(context.exception.status_code, 422)

    def test_preserve_mode_reports_missing_powerpoint_renderer(self):
        buffer = io.BytesIO()
        with zipfile.ZipFile(buffer, "w") as archive:
            archive.writestr("ppt/slides/slide1.xml", b'''<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:sp><p:txBody><a:p><a:r><a:t>Slide</a:t></a:r></a:p></p:txBody></p:sp></p:sld>''')
        project_id = "test-pptx-renderer"
        self.addCleanup(shutil.rmtree, DATA / project_id, ignore_errors=True)
        self.addCleanup(shutil.rmtree, WEB_PUBLIC_ASSETS / project_id, ignore_errors=True)
        uploaded = UploadFile(filename="sample.pptx", file=io.BytesIO(buffer.getvalue()))
        with patch("app.main._render_pptx_pdf", side_effect=RuntimeError("需要 PowerPoint 或 LibreOffice")):
            with self.assertRaises(HTTPException) as context:
                asyncio.run(extract_pptx(file=uploaded, projectId=project_id, mode="preserve"))
        self.assertEqual(context.exception.status_code, 422)
        self.assertIn("PowerPoint 或 LibreOffice", str(context.exception.detail))

    def test_preserve_mode_closes_pdf_before_cleaning_temporary_directory(self):
        buffer = io.BytesIO()
        with zipfile.ZipFile(buffer, "w") as archive:
            archive.writestr("ppt/slides/slide1.xml", b'''<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:sp><p:txBody><a:p><a:r><a:t>Slide</a:t></a:r></a:p></p:txBody></p:sp></p:sld>''')
        project_id = "test-pptx-preserve-cleanup"
        self.addCleanup(shutil.rmtree, DATA / project_id, ignore_errors=True)
        self.addCleanup(shutil.rmtree, WEB_PUBLIC_ASSETS / project_id, ignore_errors=True)
        uploaded = UploadFile(filename="sample.pptx", file=io.BytesIO(buffer.getvalue()))
        temporary_paths = []
        real_temporary_directory = tempfile.TemporaryDirectory

        def tracked_temporary_directory(*args, **kwargs):
            directory = real_temporary_directory(*args, **kwargs)
            temporary_paths.append(directory.name)
            return directory

        def render_pdf(_source, output_dir):
            pdf_path = output_dir / "source.pdf"
            doc = pymupdf.open()
            doc.new_page().insert_text((72, 72), "Slide")
            doc.save(pdf_path)
            doc.close()
            return pdf_path

        # #325: the converter check runs before the mocked renderer, so it is mocked as available to
        # keep this regression test independent of PowerPoint/LibreOffice on the test machine.
        capabilities = {"preservePptx": True, "message": ""}
        with patch("app.main.tempfile.TemporaryDirectory", side_effect=tracked_temporary_directory), patch("app.main._render_pptx_pdf", side_effect=render_pdf), patch("app.main.presentation_capabilities", return_value=capabilities):
            payload = asyncio.run(extract_pptx(file=uploaded, projectId=project_id, mode="preserve"))

        self.assertEqual(payload["pages"], 1)
        self.assertTrue((WEB_PUBLIC_ASSETS / project_id / "assets" / "slide-001.png").is_file())
        self.assertEqual(len(temporary_paths), 1)
        self.assertFalse(Path(temporary_paths[0]).exists())


if __name__ == "__main__":
    unittest.main()
