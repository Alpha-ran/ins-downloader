#!/usr/bin/env node

const puppeteer = require("puppeteer");
const fs = require("fs-extra");
const path = require("path");
const https = require("https");
const http = require("http");

const CHROME_PATH =
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

async function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function loadCookies(page) {
  const cookiePath = path.join(process.cwd(), "cookies.json");

  if (await fs.pathExists(cookiePath)) {
    const cookies = await fs.readJSON(cookiePath);

    await page.setCookie(...cookies);

    console.log("✔ cookies loaded");
  }
}

async function downloadViaXhr(page, url, filePath) {
  try {
    const buffer = await page.evaluate(async (downloadUrl) => {
      const response = await fetch(downloadUrl, {
        headers: {
          Referer: "https://www.instagram.com/",
        },
      });
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }
      const blob = await response.blob();
      const arrayBuffer = await blob.arrayBuffer();
      return Array.from(new Uint8Array(arrayBuffer));
    }, url);

    if (buffer && buffer.length > 500) {
      await fs.writeFile(filePath, Buffer.from(buffer));
      return true;
    }
    return false;
  } catch (e) {
    console.log("  ↳ XHR download error:", e.message);
    return false;
  }
}

async function download(url, filePath) {
  return new Promise((resolve, reject) => {
    const lib = url.startsWith("https") ? https : http;

    const options = {
      headers: {
        Referer: "https://www.instagram.com/",
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36",
        Accept: "*/*",
        "Accept-Encoding": "gzip, deflate, br",
        "Accept-Language": "en-US,en;q=0.9",
        Connection: "keep-alive",
        "Sec-Fetch-Dest": "image",
        "Sec-Fetch-Mode": "no-cors",
        "Sec-Fetch-Site": "cross-site",
      },
    };

    const downloadWithRetry = (downloadUrl, retryCount = 0) => {
      if (retryCount > 2) {
        reject(new Error("Max retries exceeded"));
        return;
      }

      const file = fs.createWriteStream(filePath);
      let fileSize = 0;
      let completed = false;

      const req = lib
        .get(downloadUrl, options, (res) => {
          // 处理重定向
          if (
            res.statusCode === 301 ||
            res.statusCode === 302 ||
            res.statusCode === 303 ||
            res.statusCode === 307
          ) {
            file.destroy();
            const redirectUrl = res.headers.location;
            console.log("  ↳ Redirect:", redirectUrl.substring(0, 60) + "...");
            downloadWithRetry(redirectUrl, retryCount + 1);
            return;
          }

          if (res.statusCode !== 200) {
            file.destroy();
            fs.remove(filePath).catch(() => {});
            reject(
              new Error(
                `HTTP ${res.statusCode}${
                  res.statusCode === 403
                    ? " (Forbidden - may need to wait)"
                    : ""
                }`,
              ),
            );
            return;
          }

          res.on("data", (chunk) => {
            fileSize += chunk.length;
          });

          res.pipe(file);

          file.on("finish", () => {
            if (!completed) {
              completed = true;
              file.close();
              // 验证文件大小
              if (fileSize < 500) {
                fs.remove(filePath).catch(() => {});
                reject(
                  new Error(
                    `File too small (${fileSize} bytes), likely corrupted`,
                  ),
                );
                return;
              }
              resolve();
            }
          });

          file.on("error", (err) => {
            if (!completed) {
              completed = true;
              file.destroy();
              fs.remove(filePath).catch(() => {});
              reject(err);
            }
          });

          res.on("error", (err) => {
            if (!completed) {
              completed = true;
              file.destroy();
              fs.remove(filePath).catch(() => {});
              reject(err);
            }
          });
        })
        .on("error", (err) => {
          if (!completed) {
            completed = true;
            file.destroy();
            fs.remove(filePath).catch(() => {});
            reject(err);
          }
        });

      // 增加超时时间到 60 秒
      req.setTimeout(60000, () => {
        if (!completed) {
          completed = true;
          req.destroy();
          file.destroy();
          fs.remove(filePath).catch(() => {});
          reject(new Error("Download timeout"));
        }
      });
    };

    downloadWithRetry(url);
  });
}

async function scrapeInstagram(postUrl, saveDir) {
  await fs.ensureDir(saveDir);

  const browser = await puppeteer.launch({
    headless: true,
    executablePath: CHROME_PATH,
    args: ["--no-sandbox", "--disable-setuid-sandbox"],
  });

  try {
    const page = await browser.newPage();

    // 设置请求拦截以加快加载
    await page.setRequestInterception(true);
    page.on("request", (request) => {
      const resourceType = request.resourceType();
      // 只加载必要的资源
      if (
        resourceType === "stylesheet" ||
        resourceType === "font" ||
        (resourceType === "image" && !request.url().includes("cdninstagram"))
      ) {
        request.abort();
      } else {
        request.continue();
      }
    });

    await page.setViewport({
      width: 1400,
      height: 1000,
    });

    await page.setDefaultNavigationTimeout(120000);

    await page.setUserAgent(
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36",
    );

    await loadCookies(page);

    console.log("Opening Instagram...");

    try {
      await page.goto(postUrl, {
        waitUntil: "networkidle2",
        timeout: 120000,
      });
    } catch (e) {
      console.log("Page load warning:", e.message);
      // 继续尝试，有时 Instagram 页面加载超时但内容已经在
    }

    await sleep(5000);

    let mediaUrls = [];
    let retries = 0;
    const maxRetries = 3;

    while (retries < maxRetries && mediaUrls.length === 0) {
      try {
        mediaUrls = await page.evaluate(() => {
          const urls = new Set();

          const extractSizeFromUrl = (url) => {
            // 从 URL 中提取尺寸，如 /s1080x1080/ 或 /640x640/
            const match = url.match(/\/s?(\d+)x(\d+)\//);
            if (match) {
              return Math.min(parseInt(match[1]), parseInt(match[2]));
            }
            return null;
          };

          const isAvatarOrSmallImage = (url) => {
            const lowerUrl = url.toLowerCase();

            // 检查 URL 中的明确头像标记
            if (
              lowerUrl.includes("/profile_pic/") ||
              lowerUrl.includes("/profile_picture/") ||
              lowerUrl.includes("/profilepic/") ||
              lowerUrl.includes("/user_avatar/") ||
              lowerUrl.includes("/avatar/") ||
              lowerUrl.includes("/icon/")
            ) {
              return true;
            }

            // 过滤常见头像尺寸
            if (
              lowerUrl.includes("150x150") ||
              lowerUrl.includes("110x110") ||
              lowerUrl.includes("75x75") ||
              lowerUrl.includes("64x64") ||
              lowerUrl.includes("32x32")
            ) {
              return true;
            }

            // 检查尺寸：小于 300x300 的都当成头像/小图片
            const size = extractSizeFromUrl(url);
            if (size !== null && size < 300) {
              return true;
            }

            return false;
          };

          const isValidContentUrl = (url) => {
            // 必须是 Instagram CDN 地址
            if (!url.includes("cdninstagram")) {
              return false;
            }

            // 排除所有头像和小图片
            if (isAvatarOrSmallImage(url)) {
              return false;
            }

            // 视频总是有效的
            if (url.includes(".mp4")) {
              return true;
            }

            const size = extractSizeFromUrl(url);
            if (size !== null) {
              return size >= 300;
            }

            // 无法解析尺寸时，用更严格的 URL 长度判断
            return url.length > 220;
          };

          const postRoot =
            document.querySelector("main article") ||
            document.querySelector("article") ||
            document;

          const addUrlCandidates = (candidates) => {
            candidates.forEach((candidate) => {
              if (!candidate) return;
              if (candidate.includes(" ")) {
                candidate = candidate.split(" ")[0];
              }
              if (isValidContentUrl(candidate)) {
                urls.add(candidate);
              }
            });
          };

          postRoot.querySelectorAll("picture").forEach((pic) => {
            pic.querySelectorAll("source").forEach((source) => {
              const srcSet = source.srcset;
              if (srcSet) {
                addUrlCandidates(
                  srcSet.split(",").map((s) => s.trim().split(" ")[0]),
                );
              }
            });

            const img = pic.querySelector("img");
            if (img && img.src) {
              addUrlCandidates([img.src]);
            }
          });

          postRoot.querySelectorAll("video").forEach((v) => {
            if (v.src) {
              addUrlCandidates([v.src]);
            }
            v.querySelectorAll("source").forEach((source) => {
              if (source.src) {
                addUrlCandidates([source.src]);
              }
            });
          });

          postRoot.querySelectorAll("img").forEach((img) => {
            const src = img.currentSrc || img.src;
            const srcSet = img.srcset;
            if (srcSet) {
              addUrlCandidates(
                srcSet.split(",").map((s) => s.trim().split(" ")[0]),
              );
            }
            if (src) {
              addUrlCandidates([src]);
            }
          });

          return [...urls];
        });

        if (mediaUrls.length > 0) {
          console.log(
            `\n\x1b[32m✔\x1b[0m Found ${mediaUrls.length} media files to download\n`,
          );
          break;
        } else {
          retries++;
          if (retries < maxRetries) {
            console.log(
              `  ⟳ No media found, retrying... (${retries}/${maxRetries})`,
            );
            await sleep(2000);
          }
        }
      } catch (e) {
        console.log("Error extracting URLs:", e.message);
        retries++;
        if (retries < maxRetries) {
          await sleep(2000);
        }
      }
    }

    if (mediaUrls.length === 0) {
      console.log("\x1b[31m✘\x1b[0m No media URLs found on this page");
      return;
    }

    let i = 1;
    let successCount = 0;
    let failCount = 0;

    // 打印进度标题
    console.log(
      "\x1b[36m═══════════════════════════════════════════════════════\x1b[0m",
    );
    console.log("\x1b[1m  Downloading Post Content\x1b[0m");
    console.log(
      "\x1b[36m═══════════════════════════════════════════════════════\x1b[0m\n",
    );

    for (const url of mediaUrls) {
      if (!url || url.length < 10) continue;

      try {
        const ext = url.includes(".mp4") ? "mp4" : "jpg";
        const timestamp = Date.now();
        const filePath = path.join(saveDir, `ins_${timestamp}_${i}.${ext}`);

        // 计算进度百分比和进度条
        const progress = Math.round((i / mediaUrls.length) * 100);
        const filled = Math.round((progress * 20) / 100);
        const empty = 20 - filled;
        const progressBar =
          "\x1b[33m[" +
          "█".repeat(filled) +
          "░".repeat(empty) +
          "]\x1b[0m " +
          `${progress.toString().padStart(3)}%`;

        console.log(
          `  ${progressBar} [${i}/${mediaUrls.length}] ${ext.toUpperCase()}`,
        );

        let downloadSuccess = false;

        // 先尝试直接 HTTP 下载
        try {
          await download(url, filePath);
          downloadSuccess = true;
        } catch (httpError) {
          // 如果 HTTP 失败，尝试通过浏览器 XHR 下载
          downloadSuccess = await downloadViaXhr(page, url, filePath);
        }

        if (downloadSuccess) {
          await sleep(800);

          // 验证文件
          try {
            const stats = await fs.stat(filePath);
            if (stats.size > 500) {
              const sizeMB = (stats.size / 1024 / 1024).toFixed(2);
              console.log(
                `  \x1b[32m✓\x1b[0m Saved  ${sizeMB}MB  ${path.basename(filePath)}`,
              );
              successCount++;
            } else {
              console.log(
                `  \x1b[31m✗\x1b[0m File too small (${stats.size} bytes), skipped`,
              );
              await fs.remove(filePath);
              failCount++;
            }
          } catch (statError) {
            console.log(
              `  \x1b[31m✗\x1b[0m Verification error: ${statError.message}`,
            );
            failCount++;
          }
        } else {
          failCount++;
        }

        i++;
      } catch (e) {
        console.log(`  \x1b[31m✗\x1b[0m Error: ${e.message}`);
        failCount++;
        i++;
      }
    }

    // 打印统计信息
    console.log(
      "\n\x1b[36m═══════════════════════════════════════════════════════\x1b[0m",
    );
    console.log("\x1b[1m  Download Summary\x1b[0m");
    console.log(
      "\x1b[36m═══════════════════════════════════════════════════════\x1b[0m",
    );
    console.log(
      `  \x1b[32m✓ Success\x1b[0m   : ${successCount} file${successCount !== 1 ? "s" : ""}`,
    );
    console.log(
      `  \x1b[31m✗ Failed\x1b[0m    : ${failCount} file${failCount !== 1 ? "s" : ""}`,
    );
    console.log(`  \x1b[36m📁 Location\x1b[0m : ${saveDir}`);
    console.log(
      "\x1b[36m═══════════════════════════════════════════════════════\x1b[0m\n",
    );
  } finally {
    await browser.close();
  }
}

async function main() {
  const [, , url, saveDir = "./downloads"] = process.argv;

  if (!url) {
    console.log(
      "\x1b[36m━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\x1b[0m",
    );
    console.log("\x1b[1m  Instagram Downloader\x1b[0m");
    console.log(
      "\x1b[36m━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\x1b[0m",
    );
    console.log("\nUsage: \x1b[33minsdl <post-url> [save-directory]\x1b[0m");
    console.log("\nExample:");
    console.log("  insdl https://www.instagram.com/p/ABC123/");
    console.log("  insdl https://www.instagram.com/p/ABC123/ ./my-folder\n");
    process.exit(1);
  }

  try {
    console.log(
      "\x1b[36m━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\x1b[0m",
    );
    console.log("\x1b[1m  Instagram Downloader\x1b[0m");
    console.log(
      "\x1b[36m━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\x1b[0m\n",
    );
    await scrapeInstagram(url, saveDir);
  } catch (err) {
    console.error("\x1b[31m✘ Error\x1b[0m : ", err.message);
    process.exit(1);
  }
}

main();
