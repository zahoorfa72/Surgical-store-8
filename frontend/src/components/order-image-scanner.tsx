import { useRef, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  FlatList,
  Image,
  Linking,
  Modal,
  Pressable,
  ScrollView,
  Text,
  TextInput,
  View,
} from "react-native";
import * as ImagePicker from "expo-image-picker";
import * as DocumentPicker from "expo-document-picker";
import { CameraView, useCameraPermissions } from "expo-camera";
import { recognizeText, isSupported } from "expo-mlkit-ocr";
import { extractTextFromPage, getPageCount, isAvailable as isPdfTextExtractAvailable } from "expo-pdf-text-extract";
import PdfThumbnail from "react-native-pdf-thumbnail";
import { MaterialDesignIcons } from "@react-native-vector-icons/material-design-icons";

import { Product } from "@/src/models";
import { makeStyles, useTheme } from "@/src/theme";
import { enhanceOrderLinesWithAI } from "@/src/utils/order-ai";

type ParsedItem = {
  key: string;
  product: Product | null;
  rawText: string;
  quantity: number;
  maxStock: number;
  selected: boolean;
  confidence: number;
};

type ParsedOrderLine = { itemText: string; quantity: number };

function recognitionLines(result: any): string[] {
  const positioned = (result?.blocks ?? [])
    .flatMap((block: any) => block?.lines ?? [])
    .map((line: any) => {
      const box = line?.boundingBox;
      return {
        text: String(line?.text ?? "").trim(),
        x: Number(box?.x ?? 0),
        centerY: Number(box?.y ?? 0) + Number(box?.height ?? 0) / 2,
        height: Math.max(1, Number(box?.height ?? 1)),
        hasBox: !!box && [box.x, box.y, box.width, box.height].every((value: any) => typeof value === "number" && Number.isFinite(value)) && box.width > 0 && box.height > 0,
      };
    })
    .filter((line: any) => line.text && line.hasBox);

  let blockLines: string[];
  if (positioned.length) {
    // ML Kit may emit separate OCR lines for each table cell. Join boxes whose
    // vertical centers align, then read each row from left to right.
    positioned.sort((a: any, b: any) => a.centerY - b.centerY || a.x - b.x);
    const rows: { centerY: number; height: number; parts: typeof positioned }[] = [];
    for (const line of positioned) {
      const row = rows.find((candidate) =>
        Math.abs(candidate.centerY - line.centerY) <= Math.max(8, Math.min(candidate.height, line.height) * 0.7)
      );
      if (row) {
        row.parts.push(line);
        row.centerY = row.parts.reduce((sum, part) => sum + part.centerY, 0) / row.parts.length;
        row.height = Math.max(row.height, line.height);
      } else {
        rows.push({ centerY: line.centerY, height: line.height, parts: [line] });
      }
    }
    blockLines = rows
      .sort((a, b) => a.centerY - b.centerY)
      .map((row) => row.parts.sort((a, b) => a.x - b.x).map((part) => part.text).join(" "));
  } else {
    blockLines = (result?.blocks ?? [])
      .flatMap((block: any) => (block?.lines ?? []).map((line: any) => String(line?.text ?? "")));
  }

  const unpositionedLines = (result?.blocks ?? [])
    .flatMap((block: any) => block?.lines ?? [])
    .filter((line: any) => {
      const box = line?.boundingBox;
      return !box || ![box.x, box.y, box.width, box.height].every((value: any) => typeof value === "number" && Number.isFinite(value));
    })
    .map((line: any) => String(line?.text ?? "").trim())
    .filter(Boolean);
  const textLines = positioned.length ? [] : String(result?.text ?? "").split(/\r?\n/);
  return [...blockLines, ...unpositionedLines, ...textLines]
    .map((line) => line.trim())
    .filter(Boolean)
    .filter((line, index, all) => {
      const key = normalize(line);
      return key && all.findIndex((other) => normalize(other) === key) === index;
    });
}

function parseOrderLine(line: string): ParsedOrderLine | null {
  const normalized = normalize(line);
  if (!normalized) return null;
  if (/^(?:no\.?\s*)?item\b.*\b(?:qty|quantity|price|total)\b/i.test(normalized)) return null;
  if (/^(?:no\.?\s+)?item\s+(?:qty|quantity)/i.test(normalized)) return null;

  // Supplier-receipt rows commonly look like: "1 gloves 2 80 160".
  // Remove the serial number only when three trailing numeric columns are present.
  const withoutSerial = line.trim().replace(/^\s*\d+\s*[.)]?\s+/, "");
  const columns = Array.from(withoutSerial.matchAll(/(?:^|\s)(\d+(?:[.,]\d+)?)(?=\s|$)/g));
  if (columns.length >= 3) {
    const lastThree = columns.slice(-3);
    const first = lastThree[0];
    const itemText = withoutSerial.slice(0, first.index ?? 0).trim();
    const quantity = Number(String(first[1]).replace(",", "."));
    if (itemText && Number.isFinite(quantity) && quantity > 0) {
      return { itemText, quantity: Number(quantity) > 0 ? Number(quantity) : 1 };
    }
  }

  const itemText = cleanItemText(line);
  if (!itemText) return null;
  const quantity = extractQuantity(line);
  return { itemText, quantity: Number(quantity) > 0 ? Number(quantity) : 1 };
}

function normalize(value: string) {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9\s.-]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function tokens(value: string) {
  return normalize(value).split(" ").filter((x) => x.length > 1 && !/^\d+(\.\d+)?$/.test(x));
}

function comparisonForms(value: string) {
  const base = normalize(value).replace(/\s+/g, "");
  const confused = base
    .replace(/[oO]/g, "0")
    .replace(/[iIlL]/g, "1")
    .replace(/[sS]/g, "5")
    .replace(/[bB]/g, "8")
    .replace(/[gG]/g, "6")
    .replace(/[zZ]/g, "2");
  return [base, confused];
}

function bigramScore(a: string, b: string) {
  const aa = normalize(a).replace(/\s+/g, "");
  const bb = normalize(b).replace(/\s+/g, "");
  if (aa === bb) return 1;
  if (aa.length < 2 || bb.length < 2) return 0;
  const counts = new Map<string, number>();
  for (let i = 0; i < aa.length - 1; i++) {
    const key = aa.slice(i, i + 2);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  let common = 0;
  for (let i = 0; i < bb.length - 1; i++) {
    const key = bb.slice(i, i + 2);
    const n = counts.get(key) ?? 0;
    if (n > 0) {
      common++;
      counts.set(key, n - 1);
    }
  }
  return (2 * common) / Math.max(1, aa.length + bb.length - 2);
}

function extractQuantity(line: string) {
  const normalized = normalize(line);
  const explicit = normalized.match(/(?:qty|quantity|pcs|pieces|pack|packs|x)\s*[:=-]?\s*(\d+)\b/i);
  if (explicit) return Math.max(1, Number(explicit[1]));
  const prefix = normalized.match(/^\s*(\d+)\s*(?:x|pcs|pieces)?\b/i);
  if (prefix) return Math.max(1, Number(prefix[1]));
  const suffix = normalized.match(/(?:x|pcs|pieces)\s*(\d+)\s*$/i);
  if (suffix) return Math.max(1, Number(suffix[1]));
  return 1;
}

function cleanItemText(line: string) {
  return normalize(line)
    .replace(/^\s*\d+(?:\.\d+)?\s*[x×*:-]?\s*/, "")
    .replace(/[x×*:-]?\s*\d+(?:\.\d+)?\s*$/, "")
    .trim();
}

function levenshtein(a: string, b: string) {
  const aa = normalize(a);
  const bb = normalize(b);
  const prev = Array.from({ length: bb.length + 1 }, (_, i) => i);
  for (let i = 1; i <= aa.length; i++) {
    let left = i;
    for (let j = 1; j <= bb.length; j++) {
      const cost = aa[i - 1] === bb[j - 1] ? 0 : 1;
      const next = Math.min(prev[j] + 1, left + 1, prev[j - 1] + cost);
      prev[j - 1] = left;
      left = next;
    }
    prev[bb.length] = left;
  }
  return prev[bb.length];
}

function matchProduct(line: string, products: Product[], minimum = 0.5) {
  const source = normalize(cleanItemText(line) || line);
  const sourceTokens = tokens(source);
  const sourceSet = new Set(sourceTokens);
  let best: { product: Product; score: number } | null = null;

  for (const p of products) {
    const name = normalize(p.name);
    const nameTokens = tokens(p.name);
    if (!name) continue;

    let score = nameTokens.length
      ? nameTokens.filter((t) => sourceSet.has(t)).length / nameTokens.length
      : 0;

    if (source && (source === name || source.includes(name) || name.includes(source))) score = Math.max(score, 0.92);
    if (p.sku && normalize(String(p.sku)) === source) score = 1;
    if (p.barcode && normalize(String(p.barcode)) === source) score = 1;

    const editScore = 1 - levenshtein(source, name) / Math.max(1, source.length, name.length);
    const typoScore = bigramScore(source, name);
    const confusionScore = Math.max(
      ...comparisonForms(source).flatMap((a) => comparisonForms(name).map((b) => bigramScore(a, b))),
    );

    // Strong word-level recovery for handwriting that destroys one word but leaves
    // the other words recognizable.
    const wordScores = sourceTokens.map((sw) => {
      if (sw.length < 2) return 0;
      return Math.max(
        ...nameTokens.map((nw) => {
          const d = levenshtein(sw, nw);
          return Math.max(1 - d / Math.max(sw.length, nw.length), bigramScore(sw, nw));
        }),
      );
    });
    const wordRecovery = wordScores.length
      ? wordScores.reduce((sum, value) => sum + value, 0) / wordScores.length
      : 0;

    score = Math.max(score, editScore, typoScore, confusionScore, wordRecovery * 0.97);
    if (score > (best?.score ?? 0)) best = { product: p, score };
  }
  return best && best.score >= minimum ? best : null;
}

export function OrderImageScannerModal({
  visible,
  products,
  onClose,
  onAddItems,
}: {
  visible: boolean;
  products: Product[];
  onClose: () => void;
  onAddItems: (items: { product: Product; quantity: number }[]) => void;
}) {
  const styles = useStyles();
  const { colors } = useTheme();
  const [permission, requestPermission] = useCameraPermissions();
  const cameraRef = useRef<CameraView>(null);
  const [cameraOpen, setCameraOpen] = useState(false);
  const [imageUri, setImageUri] = useState<string | null>(null);
  const [sourceLabel, setSourceLabel] = useState("Order image");
  const [processingText, setProcessingText] = useState("Reading order with on-device OCR…");
  const [items, setItems] = useState<ParsedItem[]>([]);
  const [unmatched, setUnmatched] = useState<string[]>([]);
  const [suggestions, setSuggestions] = useState<{ line: string; product: Product; score: number; quantity: number }[]>([]);
  const [processing, setProcessing] = useState(false);
  const [aiUsed, setAiUsed] = useState(false);
  const [rawText, setRawText] = useState("");

  const selectedCount = items.filter((x) => x.selected && x.product && x.quantity > 0).length;

  const reset = () => {
    setImageUri(null);
    setSourceLabel("Order image");
    setItems([]);
    setUnmatched([]);
    setSuggestions([]);
    setRawText("");
    setAiUsed(false);
  };

  const processOcrLines = async (sourceLines: string[], previewUri: string, label: string) => {
    setImageUri(previewUri);
    setSourceLabel(label);
    setRawText(sourceLines.join("\n"));
    setAiUsed(false);

    const grouped = new Map<string, ParsedItem>();
    const misses: string[] = [];
    const suggested: { line: string; product: Product; score: number; quantity: number }[] = [];
    const uncertain: { line: string; parsed: ParsedOrderLine; ocrMatch: { product: Product; score: number } | null }[] = [];

    // First pass: use on-device OCR text and inventory fuzzy matching only.
    for (const line of sourceLines) {
      const parsed = parseOrderLine(line);
      if (!parsed) continue;
      const ocrMatch = matchProduct(parsed.itemText, products, 0.45);
      if (ocrMatch && ocrMatch.score >= 0.72) {
        const existing = grouped.get(ocrMatch.product.id);
        if (existing) {
          existing.quantity += parsed.quantity;
          existing.rawText += " | " + line;
          existing.confidence = Math.max(existing.confidence, ocrMatch.score);
        } else {
          grouped.set(ocrMatch.product.id, {
            key: ocrMatch.product.id,
            product: ocrMatch.product,
            rawText: line,
            quantity: parsed.quantity,
            maxStock: Math.max(0, Number(ocrMatch.product.quantity) || 0),
            selected: true,
            confidence: ocrMatch.score,
          });
        }
      } else {
        uncertain.push({ line, parsed, ocrMatch });
      }
    }

    // Second pass: local AI is only used for OCR lines that were unclear.
    // The quantity is preserved from the OCR row; the model is asked to correct
    // the product name against the real inventory list only.
    let aiApplied = false;
    if (uncertain.length) {
      const aiInputs = uncertain.map(({ parsed }) => `${parsed.quantity} x ${parsed.itemText}`);
      let aiLines: string[] = aiInputs;
      try {
        aiLines = await enhanceOrderLinesWithAI(aiInputs, products);
      } catch {
        // AI is optional; preserve the OCR and inventory matching results.
      }
      for (let index = 0; index < uncertain.length; index++) {
        const candidate = uncertain[index];
        const aiLine = aiLines[index] ?? aiInputs[index];
        const changed = aiLine !== aiInputs[index];
        const aiMatch = changed ? matchProduct(aiLine, products, 0.55) : null;
        const fallbackMatch = candidate.ocrMatch && candidate.ocrMatch.score >= 0.60
          ? candidate.ocrMatch
          : aiMatch;
        const finalMatch = aiMatch && aiMatch.score >= 0.70 ? aiMatch : fallbackMatch;

        if (finalMatch) {
          if (changed && aiMatch) aiApplied = true;
          const product = finalMatch.product;
          const existing = grouped.get(product.id);
          if (existing) {
            existing.quantity += candidate.parsed.quantity;
            existing.rawText += " | " + candidate.line;
            existing.confidence = Math.max(existing.confidence, changed ? Math.max(finalMatch.score, 0.95) : finalMatch.score);
          } else {
            grouped.set(product.id, {
              key: product.id,
              product,
              rawText: candidate.line,
              quantity: candidate.parsed.quantity,
              maxStock: Math.max(0, Number(product.quantity) || 0),
              selected: true,
              confidence: changed && aiMatch ? Math.max(finalMatch.score, 0.95) : finalMatch.score,
            });
          }
          continue;
        }

        const suggestion = candidate.ocrMatch ?? matchProduct(candidate.parsed.itemText, products, 0.3);
        misses.push(candidate.line);
        if (suggestion) {
          suggested.push({
            line: candidate.line,
            product: suggestion.product,
            score: suggestion.score,
            quantity: candidate.parsed.quantity,
          });
        }
      }
    }

    setAiUsed(aiApplied);
    setItems(Array.from(grouped.values()));
    setUnmatched(misses);
    setSuggestions(suggested);
  };

  const processImage = async (uri: string) => {
    if (!isSupported()) {
      Alert.alert("OCR unavailable", "On-device OCR is not supported on this device.");
      return;
    }
    setImageUri(uri);
    setSourceLabel("Order image");
    setProcessingText("Reading order with on-device OCR…");
    setProcessing(true);
    try {
      const result = await recognizeText(uri);
      await processOcrLines(recognitionLines(result), uri, "Order image");
    } catch (error: any) {
      Alert.alert("Could not read order", error?.message || "Please use a clearer image and try again.");
      reset();
    } finally {
      setProcessing(false);
    }
  };

  const pickPdf = async () => {
    try {
      if (!isPdfTextExtractAvailable()) {
        Alert.alert("PDF scan requires an app update", "PDF scanning needs the updated Android app build. Install the new APK after it is built.");
        return;
      }
      const picked = await DocumentPicker.getDocumentAsync({
        type: "application/pdf",
        copyToCacheDirectory: true,
        multiple: false,
      });
      if (picked.canceled) return;
      const asset = picked.assets?.[0];
      if (!asset?.uri) throw new Error("The selected PDF file could not be opened.");

      setItems([]);
      setUnmatched([]);
      setSuggestions([]);
      setRawText("");
      setImageUri(null);
      setSourceLabel(asset.name || "PDF order");
      setProcessing(true);

      const pageCount = await getPageCount(asset.uri);
      if (!Number.isInteger(pageCount) || pageCount < 1) {
        throw new Error("The PDF does not contain readable pages.");
      }
      setSourceLabel(`${asset.name || "PDF order"} • ${pageCount} pages`);

      const allLines: string[] = [];
      const unreadablePages: number[] = [];
      let firstPageUri = "";

      // Process every page independently. Digital pages use selectable PDF
      // text; scanned pages use rendered-page OCR. Mixed PDFs are supported.
      for (let page = 0; page < pageCount; page++) {
        const pageNumber = page + 1;
        setProcessingText(`Reading PDF page ${pageNumber} of ${pageCount}…`);

        let embeddedLines: string[] = [];
        try {
          const pageText = await extractTextFromPage(asset.uri, pageNumber);
          embeddedLines = pageText.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
        } catch {
          // Scanned pages may have no selectable text.
        }

        let ocrLines: string[] = [];
        if (isSupported()) {
          try {
            const thumbnail = await PdfThumbnail.generate(asset.uri, page, {
              maxWidth: 2200,
              maxHeight: 3200,
              quality: 90,
            });
            if (!firstPageUri) {
              firstPageUri = thumbnail.uri;
              setImageUri(thumbnail.uri);
            }
            ocrLines = recognitionLines(await recognizeText(thumbnail.uri));
          } catch {
            // Keep any selectable text if page rendering/OCR is unavailable.
          }
        }

        const embeddedRows = embeddedLines.filter((line) => parseOrderLine(line)).length;
        const ocrRows = ocrLines.filter((line) => parseOrderLine(line)).length;
        const chosenLines = embeddedRows > ocrRows
          ? embeddedLines
          : ocrRows > embeddedRows
            ? ocrLines
            : embeddedRows > 0
              ? embeddedLines
              : embeddedLines.length >= ocrLines.length
                ? embeddedLines
                : ocrLines;

        if (chosenLines.length) allLines.push(...chosenLines);
        else unreadablePages.push(pageNumber);
      }

      if (!allLines.length) {
        throw new Error(`No readable text was found in any of the ${pageCount} PDF pages. The PDF may be password-protected, damaged, or too blurry to scan.`);
      }

      setProcessingText(`Matching rows found across ${pageCount} PDF page(s) with inventory…`);
      await processOcrLines(allLines, firstPageUri, `${asset.name || "PDF order"} • ${pageCount} pages`);

      if (unreadablePages.length) {
        Alert.alert(
          "Some PDF pages could not be read",
          `Processed readable pages. Could not read page(s): ${unreadablePages.join(", ")}. Scan those pages as images to add their items.`,
        );
      }
    } catch (error: any) {
      Alert.alert(
        "Could not read PDF",
        error?.message || "The PDF could not be opened. Try a normal, unprotected PDF file.",
      );
      reset();
    } finally {
      setProcessing(false);
    }
  };

  const pickImage = async () => {
    const result = await ImagePicker.launchImageLibraryAsync({
      mediaTypes: ["images"],
      quality: 0.9,
    });
    if (!result.canceled && result.assets[0]?.uri) await processImage(result.assets[0].uri);
  };

  const openCamera = async () => {
    if (!permission?.granted) {
      const next = await requestPermission();
      if (!next.granted) {
        if (!next.canAskAgain) Linking.openSettings();
        return;
      }
    }
    setCameraOpen(true);
  };

  const takePhoto = async () => {
    try {
      const photo = await cameraRef.current?.takePictureAsync({ quality: 0.9 });
      if (photo?.uri) {
        setCameraOpen(false);
        await processImage(photo.uri);
      }
    } catch (error: any) {
      Alert.alert("Camera error", error?.message || "Could not take the order photo.");
    }
  };

  const updateItem = (key: string, patch: Partial<ParsedItem>) => {
    setItems((prev) => prev.map((x) => (x.key === key ? { ...x, ...patch } : x)));
  };

  const addConfirmed = () => {
    const confirmed = items
      .filter((x) => x.selected && x.product && x.quantity > 0)
      .map((x) => ({
        product: x.product as Product,
        quantity: Number(x.quantity) > 0 ? Number(x.quantity) : 1,
      }));
    if (!confirmed.length) {
      Alert.alert("Nothing selected", "Select at least one recognized product.");
      return;
    }
    onAddItems(confirmed);
    onClose();
    reset();
  };

  return (
    <>
      <Modal visible={visible} animationType="slide" onRequestClose={onClose}>
        <View style={styles.root}>
          <View style={styles.header}>
            <View style={{ flex: 1 }}>
              <Text style={styles.title}>Scan order image</Text>
              <Text style={styles.subtitle}>Read product names and quantities from a written or printed order</Text>
            </View>
            <Pressable onPress={onClose} hitSlop={10}>
              <MaterialDesignIcons name="close" size={26} color={colors.onSurface} />
            </Pressable>
          </View>

          {!imageUri && processing ? (
            <View style={styles.processing}>
              <ActivityIndicator size="small" color={colors.brandPrimary} />
              <Text style={styles.processingText}>{processingText}</Text>
            </View>
          ) : !imageUri ? (
            <View style={styles.startArea}>
              <View style={styles.heroIcon}>
                <MaterialDesignIcons name="text-box-search-outline" size={48} color={colors.brandPrimary} />
              </View>
              <Text style={styles.heroTitle}>Scan an order</Text>
              <Text style={styles.heroText}>On-device OCR reads each row first. Local AI helps correct unclear product names only; no order is sent online. PDF item names and quantities are imported, while sale prices come from your inventory.</Text>
              <View style={styles.actionRow}>
                <Pressable style={styles.primaryBtn} onPress={openCamera}>
                  <MaterialDesignIcons name="camera-outline" size={22} color={colors.onBrandPrimary} />
                  <Text style={styles.primaryBtnText}>Take photo</Text>
                </Pressable>
                <Pressable style={styles.secondaryBtn} onPress={pickImage}>
                  <MaterialDesignIcons name="image-outline" size={22} color={colors.brandPrimary} />
                  <Text style={styles.secondaryBtnText}>Choose image</Text>
                </Pressable>
                <Pressable testID="scan-order-pdf-button" style={styles.pdfBtn} onPress={() => void pickPdf()}>
                  <MaterialDesignIcons name="file-pdf-box" size={22} color={colors.brandPrimary} />
                  <Text style={styles.secondaryBtnText}>Upload PDF order</Text>
                </Pressable>
              </View>
            </View>
          ) : (
            <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
              <Image source={{ uri: imageUri }} style={styles.preview} resizeMode="contain" />
              <Text style={styles.sourceLabel}>Source: {sourceLabel}</Text>
              {processing ? (
                <View style={styles.processing}>
                  <ActivityIndicator size="small" color={colors.brandPrimary} />
                  <Text style={styles.processingText}>{processingText}</Text>
                </View>
              ) : (
                <>
                  <View style={styles.sectionHeader}>
                    <Text style={styles.sectionTitle}>Recognized products</Text>
                    <Text style={styles.sectionMeta}>{selectedCount} selected</Text>
                  </View>
                  {aiUsed && (
                    <View style={styles.aiBadge}>
                      <MaterialDesignIcons name="brain" size={17} color={colors.brandPrimary} />
                      <Text style={styles.aiBadgeText}>On-device AI corrected OCR matches</Text>
                    </View>
                  )}

                  {items.length === 0 ? (
                    <View style={styles.emptyBox}>
                      <MaterialDesignIcons name="magnify-close" size={30} color={colors.muted} />
                      <Text style={styles.emptyText}>No inventory product could be matched.</Text>
                    </View>
                  ) : (
                    items.map((item) => {
                      const product = item.product!;
                      const over = item.quantity > item.maxStock;
                      return (
                        <View key={item.key} style={[styles.itemCard, !item.selected && styles.itemCardOff]}>
                          <Pressable
                            style={styles.check}
                            onPress={() => updateItem(item.key, { selected: !item.selected })}
                            hitSlop={8}
                          >
                            <MaterialDesignIcons
                              name={item.selected ? "checkbox-marked" : "checkbox-blank-outline"}
                              size={25}
                              color={item.selected ? colors.brandPrimary : colors.muted}
                            />
                          </Pressable>
                          <View style={{ flex: 1 }}>
                            <Text style={styles.itemName}>{product.name}</Text>
                            <Text style={styles.itemMeta}>Stock: {product.quantity} · OCR match {Math.round(item.confidence * 100)}%</Text>
                            <Text style={styles.ocrLine} numberOfLines={2}>“{item.rawText}”</Text>
                          </View>
                          <View style={styles.qtyBox}>
                            <Text style={styles.qtyLabel}>Qty</Text>
                            <TextInput
                              value={String(item.quantity)}
                              onChangeText={(text) => {
                                const n = Number(text.replace(/[^0-9]/g, ""));
                                updateItem(item.key, { quantity: Number.isFinite(n) ? n : 0 });
                              }}
                              keyboardType="decimal-pad"
                              style={[styles.qtyInput, over && { borderColor: colors.error }]}
                            />
                            <Text style={styles.maxText}>max {item.maxStock}</Text>
                          </View>
                        </View>
                      );
                    })
                  )}

                  {unmatched.length > 0 && (
                    <View style={styles.unmatchedBox}>
                      <View style={styles.unmatchedTitleRow}>
                        <MaterialDesignIcons name="alert-outline" size={20} color={colors.warning} />
                        <Text style={styles.unmatchedTitle}>Best matches — please confirm</Text>
                      </View>
                      {unmatched.map((line, i) => {
                        const suggestion = suggestions.find((s) => s.line === line);
                        return (
                          <View key={i} style={styles.suggestionRow}>
                            <View style={{ flex: 1 }}>
                              <Text style={styles.unmatchedLine}>“{line}”</Text>
                              <Text style={styles.suggestionText}>
                                {suggestion
                                  ? `Best match: ${suggestion.product.name} · ${Math.round(suggestion.score * 100)}% match`
                                  : "No close inventory product found"}
                              </Text>
                            </View>
                            {suggestion && (
                              <Pressable
                                style={styles.useSuggestionBtn}
                                onPress={() => {
                                  setItems((prev) => [...prev, {
                                    key: `suggestion-${suggestion.product.id}-${Date.now()}`,
                                    product: suggestion.product,
                                    rawText: suggestion.line,
                                    quantity: Number(suggestion.quantity) > 0 ? Number(suggestion.quantity) : 1,
                                    maxStock: suggestion.product.quantity,
                                    selected: true,
                                    confidence: suggestion.score,
                                  }]);
                                  setSuggestions((prev) => prev.filter((x) => x.line !== line));
                                  setUnmatched((prev) => prev.filter((x) => x !== line));
                                }}
                              >
                                <Text style={styles.useSuggestionText}>Use</Text>
                              </Pressable>
                            )}
                          </View>
                        );
                      })}
                      <Text style={styles.unmatchedHint}>Spelling mistakes are matched automatically. Review the suggested product before adding it to the cart.</Text>
                    </View>
                  )}

                  <View style={styles.rawBox}>
                    <Text style={styles.rawTitle}>OCR text</Text>
                    <Text style={styles.rawText}>{rawText || "No text recognized."}</Text>
                  </View>

                  <View style={styles.bottomRow}>
                    <Pressable style={styles.secondaryBtn} onPress={reset}>
                      <MaterialDesignIcons name="refresh" size={20} color={colors.brandPrimary} />
                      <Text style={styles.secondaryBtnText}>Scan again</Text>
                    </Pressable>
                    <Pressable style={styles.primaryBtn} onPress={addConfirmed}>
                      <MaterialDesignIcons name="cart-plus" size={20} color={colors.onBrandPrimary} />
                      <Text style={styles.primaryBtnText}>Add selected to cart</Text>
                    </Pressable>
                  </View>
                </>
              )}
            </ScrollView>
          )}
        </View>
      </Modal>

      <Modal visible={cameraOpen} animationType="slide" onRequestClose={() => setCameraOpen(false)}>
        <View style={styles.cameraRoot}>
          <CameraView ref={cameraRef} style={styles.camera} facing="back" />
          <View style={styles.cameraOverlay}>
            <View style={styles.cameraTop}>
              <Text style={styles.cameraTitle}>Take order photo</Text>
              <Pressable onPress={() => setCameraOpen(false)} hitSlop={10}>
                <MaterialDesignIcons name="close" size={28} color="#FFFFFF" />
              </Pressable>
            </View>
            <View style={styles.cameraFrame} />
            <Text style={styles.cameraHint}>Keep the whole order inside the frame and use good lighting.</Text>
            <Pressable style={styles.capture} onPress={takePhoto}>
              <View style={styles.captureInner} />
            </Pressable>
          </View>
        </View>
      </Modal>
    </>
  );
}

const useStyles = makeStyles((colors) => ({
  root: { flex: 1, backgroundColor: colors.surface },
  header: { flexDirection: "row", alignItems: "center", gap: 12, padding: 18, paddingTop: 22, borderBottomWidth: 1, borderBottomColor: colors.border },
  title: { fontSize: 21, fontWeight: "900", color: colors.onSurface },
  subtitle: { fontSize: 12, color: colors.muted, marginTop: 4, lineHeight: 17 },
  startArea: { flex: 1, alignItems: "center", justifyContent: "center", padding: 28 },
  heroIcon: { width: 92, height: 92, borderRadius: 46, alignItems: "center", justifyContent: "center", backgroundColor: colors.brandTertiary, marginBottom: 16 },
  heroTitle: { fontSize: 22, fontWeight: "900", color: colors.onSurface },
  heroText: { fontSize: 14, lineHeight: 21, color: colors.muted, textAlign: "center", marginTop: 8, maxWidth: 360 },
  actionRow: { width: "100%", gap: 10, marginTop: 24 },
  primaryBtn: { minHeight: 50, borderRadius: 13, paddingHorizontal: 16, backgroundColor: colors.brandPrimary, flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 8 },
  primaryBtnText: { color: colors.onBrandPrimary, fontWeight: "900", fontSize: 14 },
  secondaryBtn: { minHeight: 50, borderRadius: 13, paddingHorizontal: 16, borderWidth: 1, borderColor: colors.brandPrimary, backgroundColor: colors.surface, flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 8 },
  secondaryBtnText: { color: colors.brandPrimary, fontWeight: "900", fontSize: 14 },
  pdfBtn: { minHeight: 50, borderRadius: 13, paddingHorizontal: 16, borderWidth: 1, borderColor: colors.warning, backgroundColor: colors.warning + "12", flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 8 },
  sourceLabel: { fontSize: 11, color: colors.muted, fontWeight: "700" },
  content: { padding: 16, paddingBottom: 28, gap: 12 },
  preview: { width: "100%", height: 190, borderRadius: 14, backgroundColor: colors.surfaceTertiary },
  processing: { minHeight: 120, alignItems: "center", justifyContent: "center", gap: 10 },
  processingText: { color: colors.muted, fontSize: 14, fontWeight: "700" },
  sectionHeader: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", marginTop: 4 },
  sectionTitle: { fontSize: 17, fontWeight: "900", color: colors.onSurface },
  sectionMeta: { fontSize: 12, color: colors.brandPrimary, fontWeight: "800" },
  aiBadge: { flexDirection: "row", alignItems: "center", gap: 7, paddingHorizontal: 11, paddingVertical: 9, borderRadius: 10, backgroundColor: colors.brandTertiary, borderWidth: 1, borderColor: colors.brandPrimary + "40" },
  aiBadgeText: { fontSize: 11, color: colors.brandPrimary, fontWeight: "800" },
  itemCard: { flexDirection: "row", alignItems: "center", gap: 9, borderWidth: 1, borderColor: colors.border, borderRadius: 14, padding: 12, backgroundColor: colors.surfaceSecondary },
  itemCardOff: { opacity: 0.55 },
  check: { width: 28, alignItems: "center" },
  itemName: { fontSize: 14, fontWeight: "800", color: colors.onSurface },
  itemMeta: { fontSize: 11, color: colors.muted, marginTop: 3 },
  ocrLine: { fontSize: 11, color: colors.onSurfaceSecondary, marginTop: 5 },
  qtyBox: { width: 72, alignItems: "center" },
  qtyLabel: { fontSize: 10, color: colors.muted, fontWeight: "700" },
  qtyInput: { width: 62, height: 40, borderWidth: 1, borderColor: colors.border, borderRadius: 9, backgroundColor: colors.surface, textAlign: "center", fontWeight: "800", color: colors.onSurface, marginTop: 3 },
  maxText: { fontSize: 9, color: colors.muted, marginTop: 2 },
  unmatchedBox: { borderWidth: 1, borderColor: colors.warning, borderRadius: 13, padding: 13, backgroundColor: colors.warning + "12" },
  unmatchedTitleRow: { flexDirection: "row", alignItems: "center", gap: 6, marginBottom: 6 },
  unmatchedTitle: { fontSize: 14, fontWeight: "900", color: colors.warning },
  unmatchedLine: { fontSize: 13, color: colors.onSurface, marginTop: 4 },
  suggestionRow: { flexDirection: "row", alignItems: "center", gap: 10, marginTop: 7, padding: 9, borderRadius: 10, backgroundColor: colors.surface },
  suggestionText: { flex: 1, fontSize: 11, color: colors.onSurfaceSecondary, lineHeight: 16 },
  useSuggestionBtn: { minHeight: 36, paddingHorizontal: 14, borderRadius: 9, backgroundColor: colors.brandPrimary, alignItems: "center", justifyContent: "center" },
  useSuggestionText: { color: colors.onBrandPrimary, fontSize: 12, fontWeight: "900" },
  unmatchedHint: { fontSize: 11, color: colors.muted, marginTop: 8, lineHeight: 16 },
  rawBox: { borderWidth: 1, borderColor: colors.border, borderRadius: 13, padding: 13, backgroundColor: colors.surfaceTertiary },
  rawTitle: { fontSize: 12, fontWeight: "900", color: colors.onSurface, marginBottom: 6 },
  rawText: { fontSize: 11, lineHeight: 17, color: colors.muted },
  bottomRow: { flexDirection: "row", gap: 9, marginTop: 4 },
  cameraRoot: { flex: 1, backgroundColor: "#000" },
  camera: { flex: 1 },
  cameraOverlay: { position: "absolute", left: 0, right: 0, top: 0, bottom: 0, alignItems: "center", justifyContent: "space-between", padding: 22, paddingTop: 52, paddingBottom: 36 },
  cameraTop: { width: "100%", flexDirection: "row", justifyContent: "space-between", alignItems: "center" },
  cameraTitle: { color: "#FFF", fontSize: 20, fontWeight: "900" },
  cameraFrame: { width: "88%", height: 300, borderWidth: 2, borderColor: "#FFF", borderRadius: 18 },
  cameraHint: { color: "#FFF", fontSize: 13, textAlign: "center", paddingHorizontal: 20 },
  capture: { width: 78, height: 78, borderRadius: 39, borderWidth: 5, borderColor: "#FFF", alignItems: "center", justifyContent: "center" },
  captureInner: { width: 58, height: 58, borderRadius: 29, backgroundColor: "#FFF" },
  emptyBox: { borderWidth: 1, borderColor: colors.border, borderRadius: 13, padding: 24, alignItems: "center", gap: 8 },
  emptyText: { fontSize: 13, color: colors.muted, textAlign: "center" },
}));
