from __future__ import annotations

import importlib
from collections.abc import Callable, Iterable, Iterator, Mapping, Sequence
from types import TracebackType
from typing import IO, Protocol, cast


class PilExif(Protocol):
    def items(self) -> Iterable[tuple[int, object]]: ...
    def __bool__(self) -> bool: ...


class PilImage(Protocol):
    @property
    def width(self) -> int: ...
    @property
    def height(self) -> int: ...
    @property
    def format(self) -> str | None: ...
    @property
    def mode(self) -> str: ...
    def __enter__(self) -> PilImage: ...
    def __exit__(
        self,
        exc_type: type[BaseException] | None,
        exc_val: BaseException | None,
        exc_tb: TracebackType | None,
    ) -> bool | None: ...
    def copy(self) -> PilImage: ...
    def thumbnail(self, size: tuple[int, int]) -> None: ...
    def convert(self, mode: str) -> PilImage: ...
    def split(self) -> Sequence[PilImage]: ...
    def paste(self, im: PilImage, mask: PilImage | None = None) -> None: ...
    def save(self, fp: IO[bytes], format: str | None = None, **params: object) -> None: ...
    def getexif(self) -> PilExif: ...
    def resize(self, size: tuple[int, int]) -> PilImage: ...
    def getextrema(self) -> object: ...


class PilImageModule(Protocol):
    def open(self, fp: str) -> PilImage: ...
    def new(self, mode: str, size: tuple[int, int], color: tuple[int, int, int]) -> PilImage: ...


class PilImageOpsModule(Protocol):
    def exif_transpose(self, image: PilImage) -> PilImage: ...


class PilExifTagsModule(Protocol):
    TAGS: Mapping[int, str]


class SevenZipInfo(Protocol):
    @property
    def filename(self) -> str: ...
    @property
    def is_directory(self) -> bool: ...
    @property
    def uncompressed(self) -> int | None: ...


class BytesIOFactory(Protocol):
    @property
    def products(self) -> Mapping[str, IO[bytes]]: ...


class SevenZipFile(Protocol):
    def __enter__(self) -> SevenZipFile: ...
    def __exit__(
        self,
        exc_type: type[BaseException] | None,
        exc_val: BaseException | None,
        exc_tb: TracebackType | None,
    ) -> bool | None: ...
    def list(self) -> list[SevenZipInfo]: ...
    def extract(self, *, targets: list[str], factory: BytesIOFactory) -> None: ...


class RarInfo(Protocol):
    @property
    def filename(self) -> str: ...
    @property
    def file_size(self) -> int: ...
    def is_dir(self) -> bool: ...


class RarFile(Protocol):
    def __enter__(self) -> RarFile: ...
    def __exit__(
        self,
        exc_type: type[BaseException] | None,
        exc_val: BaseException | None,
        exc_tb: TracebackType | None,
    ) -> bool | None: ...
    def infolist(self) -> list[RarInfo]: ...
    def read(self, info: RarInfo) -> bytes: ...


class PdfBitmap(Protocol):
    def to_pil(self) -> PilImage: ...


class PdfiumPage(Protocol):
    def get_size(self) -> tuple[float, float]: ...
    def render(self, *, scale: float) -> PdfBitmap: ...
    def close(self) -> None: ...


class PdfiumDocument(Protocol):
    def __getitem__(self, index: int) -> PdfiumPage: ...
    def close(self) -> None: ...


class PdfReaderPage(Protocol):
    def extract_text(self) -> str | None: ...


class PdfReader(Protocol):
    @property
    def pages(self) -> Sequence[PdfReaderPage]: ...
    @property
    def is_encrypted(self) -> bool: ...
    def decrypt(self, password: str) -> object: ...


class DocxParagraph(Protocol):
    @property
    def text(self) -> str: ...


class DocxCell(Protocol):
    @property
    def text(self) -> str: ...


class DocxRow(Protocol):
    @property
    def cells(self) -> Sequence[DocxCell]: ...


class DocxTable(Protocol):
    @property
    def rows(self) -> Sequence[DocxRow]: ...


class DocxDocument(Protocol):
    @property
    def paragraphs(self) -> Sequence[DocxParagraph]: ...
    @property
    def tables(self) -> Sequence[DocxTable]: ...


class XlsxSheet(Protocol):
    def iter_rows(
        self, *, min_row: int, max_row: int, max_col: int, values_only: bool
    ) -> Iterable[tuple[object, ...]]: ...


class XlsxWorkbook(Protocol):
    @property
    def sheetnames(self) -> Sequence[str]: ...
    def __getitem__(self, key: str) -> XlsxSheet: ...
    def close(self) -> None: ...


class PptxShape(Protocol):
    @property
    def has_text_frame(self) -> bool: ...
    @property
    def text(self) -> str: ...


class PptxShapes(Protocol):
    def __iter__(self) -> Iterator[PptxShape]: ...
    @property
    def title(self) -> PptxShape | None: ...


class PptxSlide(Protocol):
    @property
    def shapes(self) -> PptxShapes: ...


class PptxPresentation(Protocol):
    @property
    def slides(self) -> Sequence[PptxSlide]: ...


class PytesseractModule(Protocol):
    def image_to_string(self, image: PilImage, *, lang: str = ..., timeout: int = ...) -> str: ...


RapidOcrResultRow = Sequence[object]
RapidOcrRunner = Callable[[PilImage], tuple[list[RapidOcrResultRow] | None, object]]


def _import_attr(module_name: str, attr_name: str) -> object:
    module = importlib.import_module(module_name)
    return getattr(module, attr_name)


def load_py7zr() -> tuple[Callable[..., SevenZipFile], Callable[..., BytesIOFactory]]:
    open_archive = cast(Callable[..., SevenZipFile], _import_attr("py7zr", "SevenZipFile"))
    bytes_factory = cast(Callable[..., BytesIOFactory], _import_attr("py7zr.io", "BytesIOFactory"))
    return open_archive, bytes_factory


def load_rarfile() -> Callable[[str], RarFile]:
    return cast(Callable[[str], RarFile], _import_attr("rarfile", "RarFile"))


def load_pil() -> tuple[PilImageModule, PilImageOpsModule, PilExifTagsModule]:
    image_mod = cast(PilImageModule, importlib.import_module("PIL.Image"))
    image_ops_mod = cast(PilImageOpsModule, importlib.import_module("PIL.ImageOps"))
    exif_tags_mod = cast(PilExifTagsModule, importlib.import_module("PIL.ExifTags"))
    return image_mod, image_ops_mod, exif_tags_mod


def load_pypdfium2() -> Callable[[str], PdfiumDocument]:
    return cast(Callable[[str], PdfiumDocument], _import_attr("pypdfium2", "PdfDocument"))


def load_pypdf() -> Callable[[str], PdfReader]:
    return cast(Callable[[str], PdfReader], _import_attr("pypdf", "PdfReader"))


def load_docx() -> Callable[[str], DocxDocument]:
    return cast(Callable[[str], DocxDocument], _import_attr("docx", "Document"))


def load_openpyxl() -> Callable[..., XlsxWorkbook]:
    return cast(Callable[..., XlsxWorkbook], _import_attr("openpyxl", "load_workbook"))


def load_pptx() -> Callable[[str], PptxPresentation]:
    return cast(Callable[[str], PptxPresentation], _import_attr("pptx", "Presentation"))


def load_pytesseract() -> PytesseractModule:
    return cast(PytesseractModule, importlib.import_module("pytesseract"))


def load_rapidocr() -> Callable[[], RapidOcrRunner]:
    return cast(Callable[[], RapidOcrRunner], _import_attr("rapidocr_onnxruntime", "RapidOCR"))
