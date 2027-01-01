import { describe, expect, it } from "vitest";
import { ArchivedFormat } from "@linkwarden/types/global";
import { uploadFileForm } from "./uploadFileForm";

const singleFile = (url: string, title = "Saved page") =>
  `<!DOCTYPE html> <html lang="en"><!--
 Page saved with SingleFile
 url: ${url}
 saved date: Tue Dec 08 2026 10:00:00 GMT+0000 (Coordinated Universal Time)
--><head><meta charset="utf-8"><title>${title}</title></head><body><p>Hi</p></body></html>`;

const file = (body: string, type: string, name: string) =>
  new File([body], name, { type });

const fieldsOf = (body: FormData) => {
  const fields: Record<string, string[]> = {};
  body.forEach((value, key) => {
    if (typeof value === "string") (fields[key] ??= []).push(value);
  });
  return fields;
};

describe("uploadFileForm", () => {
  it("sends a file with the Link's details to POST /api/v1/archives", async () => {
    const pdf = file("%PDF-1.4\n%%EOF\n", "application/pdf", "report.pdf");

    const { path, body } = await uploadFileForm(
      {
        name: "Q3 report",
        description: "Numbers",
        collection: { id: 12, name: "Work" },
        tags: [{ name: "finance" }, { id: 3, name: "q3" }],
      },
      pdf
    );

    expect(path).toBe(`/api/v1/archives?format=${ArchivedFormat.pdf}`);
    expect(body.get("file")).toBeInstanceOf(File);
    expect((body.get("file") as File).name).toBe("report.pdf");
    // Collection by id wins over its name, like POST /api/v1/links
    expect(fieldsOf(body)).toEqual({
      name: ["Q3 report"],
      description: ["Numbers"],
      collectionId: ["12"],
      tags: ["finance", "q3"],
    });
  });

  it("names a collection that has no id yet, and leaves the name to the server", async () => {
    const { path, body } = await uploadFileForm(
      { name: "", collection: { name: "Unorganized" }, tags: [] },
      file("x", "image/jpeg", "photo.jpg")
    );

    expect(path).toBe(`/api/v1/archives?format=${ArchivedFormat.jpeg}`);
    expect(fieldsOf(body)).toEqual({ collectionName: ["Unorganized"] });
  });

  it("gives an HTML file the address and title it was saved with", async () => {
    const url = "https://example.com/article?id=7";

    const { path, body } = await uploadFileForm(
      { collection: { name: "Unorganized" } },
      file(singleFile(url, "The article"), "text/html", "page.html")
    );

    expect(path).toBe(`/api/v1/archives?format=${ArchivedFormat.monolith}`);
    expect(fieldsOf(body)).toEqual({
      url: [url],
      name: ["The article"],
      collectionName: ["Unorganized"],
    });
  });

  it("names a saved page without a title after its address", async () => {
    const url = "https://example.com/untitled";
    const untitled = singleFile(url).replace("<title>Saved page</title>", "");

    const { body } = await uploadFileForm(
      {},
      file(untitled, "text/html", "page.html")
    );

    expect(fieldsOf(body)).toEqual({ url: [url], name: [url] });
  });

  it("keeps an address over 2048 characters whole", async () => {
    const url = `https://example.com/share#${"a".repeat(3676)}`;

    const { body } = await uploadFileForm(
      {},
      file(singleFile(url, "The article"), "text/html", "page.html")
    );

    expect(fieldsOf(body)).toEqual({
      url: [url],
      name: ["The article"],
    });
  });

  it("keeps a name the user typed over the page's title", async () => {
    const { body } = await uploadFileForm(
      { name: "Mine" },
      file(singleFile("https://example.com/"), "text/html", "page.html")
    );

    expect(fieldsOf(body).name).toEqual(["Mine"]);
  });

  it("sends no address for an HTML file without one, or for other files", async () => {
    const plain = await uploadFileForm(
      {},
      file(
        "<html><head><title>Notes</title></head><body></body></html>",
        "text/html",
        "notes.html"
      )
    );
    expect(fieldsOf(plain.body)).toEqual({});

    // Only HTML is read for a saved address
    const pdf = await uploadFileForm(
      {},
      file(singleFile("https://example.com/"), "application/pdf", "a.pdf")
    );
    expect(fieldsOf(pdf.body)).toEqual({});
  });

  it("turns down a file type that can't be uploaded before sending anything", async () => {
    await expect(
      uploadFileForm({}, file("text", "text/csv", "data.csv"))
    ).rejects.toThrow("Invalid file type.");
    await expect(uploadFileForm({}, file("x", "", "unknown"))).rejects.toThrow(
      "Invalid file type."
    );
  });
});
