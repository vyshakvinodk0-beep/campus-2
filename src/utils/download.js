/**
 * Safely trigger a browser file download from an Axios Blob response
 * without prematurely removing the anchor or revoking the Object URL,
 * and decode JSON error messages when responseType is 'blob'.
 */
export function triggerBlobDownload(data, filename, mimeType = 'application/pdf') {
  const blob = data instanceof Blob ? data : new Blob([data], { type: mimeType });
  const url = window.URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.style.display = 'none';
  document.body.appendChild(link);
  link.click();
  setTimeout(() => {
    if (link.parentNode) {
      link.parentNode.removeChild(link);
    }
    window.URL.revokeObjectURL(url);
  }, 15000);
}

export async function extractBlobErrorMessage(err, fallbackMessage) {
  const raw = err?.response?.data;
  if (raw instanceof Blob) {
    try {
      const text = await raw.text();
      const parsed = JSON.parse(text);
      if (parsed?.detail) return parsed.detail;
    } catch {
      // fall through to fallback
    }
  }
  return err?.response?.data?.detail || err?.message || fallbackMessage;
}
