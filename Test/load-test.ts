// Bypass self-signed SSL certificate errors for https://localhost
process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';

const API_URL = 'https://localhost:3000/api/process-invoice';
const API_KEY = 'Lri6G0qYmor7RkmLmRaLBg3IF8dlOai7NRsqUSaT';
const CONCURRENCY = 50;

const FILE_URLS = [
  'https://storage.googleapis.com/referrercrm/production/temp/20261124185133_Sales_JWW_EI_358bill.pdf',
  'https://storage.googleapis.com/referrercrm/production/CRM-20261124096197/20261124220034_JPEG_20261124_215943_80426743426974867.jpg',
];

interface RequestMetric {
  requestId: number;
  fileType: string;
  status: number | string;
  durationMs: number;
  success: boolean;
  error?: string;
}

async function sendInvoiceRequest(id: number, fileUrl: string): Promise<RequestMetric> {
  const start = performance.now();
  const fileType = fileUrl.endsWith('.pdf') ? 'PDF' : 'JPG';

  try {
    const response = await fetch(API_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-API-Key': API_KEY,
      },
      body: JSON.stringify({ fileUrl }),
    });

    // Consume response body to measure full end-to-end processing time
    const responseText = await response.text();
    const durationMs = Number((performance.now() - start).toFixed(2));

    return {
      requestId: id,
      fileType,
      status: response.status,
      durationMs,
      success: response.ok,
      error: response.ok ? undefined : responseText.slice(0, 100),
    };
  } catch (err) {
    const durationMs = Number((performance.now() - start).toFixed(2));
    return {
      requestId: id,
      fileType,
      status: 'NETWORK_ERROR',
      durationMs,
      success: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

async function runConcurrentLoadTest(): Promise<void> {
  console.log(`Sending ${CONCURRENCY} concurrent requests to ${API_URL}...\n`);
  const batchStart = performance.now();

  // Alternate between the PDF and JPG URLs across the 10 concurrent requests
  const tasks = Array.from({ length: CONCURRENCY }, (_, index) => {
    const url = FILE_URLS[index % FILE_URLS.length];
    return sendInvoiceRequest(index + 1, url);
  });

  const results = await Promise.all(tasks);
  const totalBatchTime = (performance.now() - batchStart).toFixed(2);

  console.table(results);

  const passed = results.filter((r) => r.success).length;
  const avgLatency = (results.reduce((sum, r) => sum + r.durationMs, 0) / results.length).toFixed(
    2,
  );

  console.log(`\nSummary:`);
  console.log(`- Succeeded: ${passed}/${CONCURRENCY}`);
  console.log(`- Average Response Time: ${avgLatency} ms`);
  console.log(`- Total Concurrent Batch Time: ${totalBatchTime} ms`);
}

runConcurrentLoadTest();
