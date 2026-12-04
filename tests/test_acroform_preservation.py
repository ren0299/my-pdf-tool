from __future__ import annotations

import os
from io import BytesIO
from pathlib import Path
import unittest

from pypdf import PdfReader, PdfWriter
from pypdf.generic import ArrayObject, DictionaryObject, NameObject, NumberObject, TextStringObject

from pdf_operations import assemble_workspace, _inherited_widget_value, _qualified_widget_name, replace_selected_pages


FORM80 = Path(os.environ.get("PDF_WORKBENCH_FORM80", ""))


def _read(data: bytes) -> PdfReader:
    reader = PdfReader(BytesIO(data), strict=True)
    if reader.is_encrypted:
        if not reader.decrypt(""):
            raise AssertionError("The test PDF could not be decrypted with an empty password")
    return reader


def _widgets(reader: PdfReader):
    result = []
    for page_index, page in enumerate(reader.pages):
        for reference in page.get("/Annots", []):
            widget = reference.get_object()
            if str(widget.get("/Subtype", "")) == "/Widget":
                result.append((page_index, widget))
    return result


def _appearance_states(widget):
    appearance = widget.get("/AP")
    appearance = appearance.get_object() if hasattr(appearance, "get_object") else appearance
    normal = appearance.get("/N") if appearance else None
    normal = normal.get_object() if hasattr(normal, "get_object") else normal
    return {str(key) for key in normal.keys()} if hasattr(normal, "keys") else set()


def _field_tree(reader):
    root = reader.trailer["/Root"]["/AcroForm"].get_object()
    fields = []

    def visit(reference, ancestors=()):
        field = reference.get_object() if hasattr(reference, "get_object") else reference
        name = str(field.get("/T", ""))
        path = ancestors + ((name,) if name else ())
        kids = field.get("/Kids")
        if kids:
            for child in kids:
                visit(child, path)
        elif path or field.get("/FT") is not None:
            fields.append((".".join(path), str(field.get("/FT", ""))))

    for field in root.get("/Fields", []):
        visit(field)
    return sorted(fields)


def _page_specs(reader: PdfReader):
    return [
        {"sourceIndex": 0, "pageIndex": index, "rotation": 0, "overlay": "", "widgetEdits": [], "checkboxEdits": []}
        for index in range(len(reader.pages))
    ]


@unittest.skipUnless(FORM80.is_file(), "Set PDF_WORKBENCH_FORM80 to the local filled Form 80 PDF")
class Form80AcroFormTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.source_bytes = FORM80.read_bytes()
        cls.source = _read(cls.source_bytes)
        cls.source_fields = cls.source.get_fields() or {}
        cls.source_widgets = _widgets(cls.source)

    def test_save_as_keeps_fields_widgets_and_checkbox_appearance_states(self):
        source_specs = _page_specs(self.source)
        text_targets = [
            (page_index, widget, _qualified_widget_name(widget))
            for page_index, widget in self.source_widgets
            if str(_inherited_widget_value(widget, "/FT") or "") == "/Tx"
            and _qualified_widget_name(widget)
        ][:2]
        self.assertEqual(len(text_targets), 2)

        checked = []
        unchecked = []
        for page_index, widget in self.source_widgets:
            if str(_inherited_widget_value(widget, "/FT") or "") != "/Btn":
                continue
            appearance = widget.get("/AP")
            appearance = appearance.get_object() if hasattr(appearance, "get_object") else appearance
            normal = appearance.get("/N") if appearance else None
            normal = normal.get_object() if hasattr(normal, "get_object") else normal
            on_state = next((str(key).lstrip("/") for key in normal.keys() if str(key) != "/Off"), None) if hasattr(normal, "keys") else None
            if on_state:
                target = (page_index, widget, _qualified_widget_name(widget), on_state)
                (checked if str(widget.get("/AS", "/Off")) != "/Off" else unchecked).append(target)
        self.assertTrue(checked)
        self.assertTrue(unchecked)
        checkbox_targets = [checked[0], unchecked[0]]
        expected_checkbox_states = {}
        expected_field_values = {}
        for page_index, widget, name, on_state in checkbox_targets:
            rect = tuple(float(value) for value in widget["/Rect"])
            target_state = "/Off" if str(widget.get("/AS", "/Off")) != "/Off" else f"/{on_state}"
            expected_checkbox_states[(page_index, name, rect)] = (target_state, _appearance_states(widget))
            expected_field_values[name] = target_state

        for number, (page_index, widget, name) in enumerate(text_targets, start=1):
            source_specs[page_index]["widgetEdits"].append({
                "name": name,
                "rect": [float(value) for value in widget["/Rect"]],
                "value": f"ACROFORM-ROUNDTRIP-{number}",
            })
        for page_index, widget, name, on_state in checkbox_targets:
            old_checked = str(widget.get("/AS", "/Off")) != "/Off"
            source_specs[page_index]["checkboxEdits"].append({
                "name": name,
                "rect": [float(value) for value in widget["/Rect"]],
                "checked": not old_checked,
                "color": "#198754",
                "onValueName": on_state,
            })

        output, page_count = assemble_workspace([self.source_bytes], source_specs, "preserve")
        result = _read(output)
        fields = result.get_fields() or {}
        self.assertFalse(result.is_encrypted)
        self.assertNotIn("/Encrypt", result.trailer)
        self.assertEqual(page_count, 19)
        self.assertEqual(len(result.pages), 19)
        self.assertEqual(set(fields), set(self.source_fields))
        self.assertEqual(len(_widgets(result)), len(self.source_widgets))
        self.assertEqual(_field_tree(result), _field_tree(self.source))
        self.assertEqual(
            sum(str(_inherited_widget_value(widget, "/FT") or "") == "/Btn" and str(widget.get("/AS", "/Off")) != "/Off" for _, widget in _widgets(result)),
            sum(str(_inherited_widget_value(widget, "/FT") or "") == "/Btn" and str(widget.get("/AS", "/Off")) != "/Off" for _, widget in self.source_widgets),
        )
        result_widget_map = {
            (page_index, _qualified_widget_name(widget), tuple(float(value) for value in widget["/Rect"])): widget
            for page_index, widget in _widgets(result)
        }
        for key, (expected_state, appearance_states) in expected_checkbox_states.items():
            widget = result_widget_map[key]
            self.assertEqual(str(widget.get("/AS", "/Off")), expected_state)
            self.assertIn(expected_state, _appearance_states(widget))
            self.assertEqual(appearance_states | {"/Off"}, _appearance_states(widget))
            self.assertEqual(str(_inherited_widget_value(widget, "/V")), expected_field_values[key[1]])
        for number, (_, _, name) in enumerate(text_targets, start=1):
            self.assertEqual(str(fields[name].get("/V", "")), f"ACROFORM-ROUNDTRIP-{number}")
        for name, original_field in self.source_fields.items():
            self.assertEqual(str(fields[name].get("/FT")), str(original_field.get("/FT")))
            if "/DV" in original_field:
                self.assertEqual(fields[name].get("/DV"), original_field.get("/DV"))
        acroform = result.trailer["/Root"]["/AcroForm"].get_object()
        for key in ("/Fields", "/DR", "/DA"):
            self.assertIn(key, acroform)
        for page in result.pages:
            for _, widget in [(None, ref.get_object()) for ref in page.get("/Annots", []) if str(ref.get_object().get("/Subtype", "")) == "/Widget"]:
                self.assertEqual(widget.get("/P"), page.indirect_reference)
        source_acroform = self.source.trailer["/Root"]["/AcroForm"].get_object()
        self.assertEqual(str(acroform.get("/DA")), str(source_acroform.get("/DA")))
        source_resources = source_acroform["/DR"].get_object()
        output_resources = acroform["/DR"].get_object()
        self.assertEqual(set(map(str, output_resources.keys())), set(map(str, source_resources.keys())))
        for category in source_resources:
            self.assertEqual(
                set(map(str, output_resources[category].get_object().keys())),
                set(map(str, source_resources[category].get_object().keys())),
            )

    def test_save_as_preserves_crop_and_media_boxes(self):
        output, _ = assemble_workspace([self.source_bytes], _page_specs(self.source), "preserve")
        result = _read(output)
        for source_page, output_page in zip(self.source.pages, result.pages):
            self.assertEqual(list(output_page.mediabox), list(source_page.mediabox))
            self.assertEqual(list(output_page.cropbox), list(source_page.cropbox))
            source_resources = source_page.get("/Resources")
            output_resources = output_page.get("/Resources")
            source_resources = source_resources.get_object() if hasattr(source_resources, "get_object") else source_resources
            output_resources = output_resources.get_object() if hasattr(output_resources, "get_object") else output_resources
            self.assertEqual(set(map(str, output_resources.keys())), set(map(str, source_resources.keys())))
            for category in source_resources:
                source_category = source_resources[category].get_object() if hasattr(source_resources[category], "get_object") else source_resources[category]
                output_category = output_resources[category].get_object() if hasattr(output_resources[category], "get_object") else output_resources[category]
                if hasattr(source_category, "keys"):
                    self.assertEqual(set(map(str, output_category.keys())), set(map(str, source_category.keys())))
                else:
                    self.assertEqual(list(map(str, output_category)), list(map(str, source_category)))

    def test_explicit_flatten_mode_removes_form_interactivity(self):
        output, page_count = assemble_workspace([self.source_bytes], _page_specs(self.source), "flatten")
        result = _read(output)
        self.assertEqual(page_count, 19)
        self.assertEqual(len(result.pages), 19)
        self.assertNotIn("/AcroForm", result.trailer["/Root"])
        self.assertFalse(_widgets(result))

    def test_page_replacement_migrates_only_replacement_page_widgets(self):
        target_page = 1
        replacement_page = 0
        expected_widgets = len(self.source_widgets)
        expected_widgets -= sum(page_index == target_page for page_index, _ in self.source_widgets)
        expected_widgets += sum(page_index == replacement_page for page_index, _ in self.source_widgets)
        output, page_count, inserted = replace_selected_pages(FORM80, [(FORM80, "1")], "2")
        result = _read(output)
        self.assertEqual((page_count, inserted), (19, 1))
        self.assertEqual(len(_widgets(result)), expected_widgets)
        for page in result.pages:
            for reference in page.get("/Annots", []):
                widget = reference.get_object()
                if str(widget.get("/Subtype", "")) == "/Widget":
                    self.assertEqual(widget.get("/P"), page.indirect_reference)

    def test_merge_namespaces_duplicate_field_names_without_losing_widgets(self):
        specs = _page_specs(self.source)
        second_specs = [dict(spec, sourceIndex=1) for spec in specs]
        output, page_count = assemble_workspace([self.source_bytes, self.source_bytes], specs + second_specs, "preserve")
        result = _read(output)
        output_widgets = _widgets(result)
        self.assertEqual((page_count, len(result.pages)), (38, 38))
        self.assertEqual(len(output_widgets), len(self.source_widgets) * 2)
        first_names = {_qualified_widget_name(widget) for _, widget in output_widgets[:len(self.source_widgets)]}
        second_names = {_qualified_widget_name(widget) for _, widget in output_widgets[len(self.source_widgets):]}
        source_names = {_qualified_widget_name(widget) for _, widget in self.source_widgets}
        self.assertEqual(first_names, source_names)
        self.assertEqual(second_names, {f"Imported2.{name}" for name in source_names})
        self.assertTrue(first_names.isdisjoint(second_names))
        acroform = result.trailer["/Root"]["/AcroForm"].get_object()
        imported_root = next(
            reference.get_object()
            for reference in acroform["/Fields"]
            if str(reference.get_object().get("/T", "")) == "Imported2"
        )
        imported_da = str(imported_root.get("/DA", ""))
        self.assertIn("/Imported2_Helv", imported_da)
        output_fonts = acroform["/DR"].get_object()["/Font"].get_object()
        self.assertIn("/Imported2_Helv", {str(name) for name in output_fonts.keys()})
        for page in result.pages:
            for reference in page.get("/Annots", []):
                widget = reference.get_object()
                if str(widget.get("/Subtype", "")) == "/Widget":
                    self.assertEqual(widget.get("/P"), page.indirect_reference)


class SignatureWidgetTests(unittest.TestCase):
    def test_signature_widget_survives_interactive_export(self):
        writer = PdfWriter()
        page = writer.add_blank_page(width=200, height=200)
        widget = DictionaryObject({
            NameObject("/Type"): NameObject("/Annot"),
            NameObject("/Subtype"): NameObject("/Widget"),
            NameObject("/Rect"): ArrayObject([NumberObject(20), NumberObject(20), NumberObject(120), NumberObject(60)]),
            NameObject("/FT"): NameObject("/Sig"),
            NameObject("/T"): TextStringObject("signature_field"),
            NameObject("/P"): page.indirect_reference,
        })
        widget_ref = writer._add_object(widget)
        page[NameObject("/Annots")] = ArrayObject([widget_ref])
        acroform = DictionaryObject({NameObject("/Fields"): ArrayObject([widget_ref])})
        writer._root_object[NameObject("/AcroForm")] = writer._add_object(acroform)
        source = BytesIO()
        writer.write(source)

        output, _ = assemble_workspace(
            [source.getvalue()],
            [{"sourceIndex": 0, "pageIndex": 0, "rotation": 0, "overlay": "", "widgetEdits": [], "checkboxEdits": []}],
            "preserve",
        )
        result = PdfReader(BytesIO(output), strict=True)
        fields = result.get_fields() or {}
        self.assertEqual(str(fields["signature_field"].get("/FT")), "/Sig")
        self.assertEqual(len(_widgets(result)), 1)
        self.assertEqual(_widgets(result)[0][1].get("/P"), result.pages[0].indirect_reference)


if __name__ == "__main__":
    unittest.main()
