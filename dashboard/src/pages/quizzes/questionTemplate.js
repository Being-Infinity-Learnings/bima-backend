import * as XLSX from "xlsx";

const SAMPLE_TEMPLATE_ROWS = [
  {
    "Question Text": "Which data structure uses LIFO (Last In First Out) principle?",
    "Option A": "Queue",
    "Option B": "Stack",
    "Option C": "Binary Tree",
    "Option D": "Array",
    "Correct Option": "B",
    "Timer (seconds)": 30,
    "Image URL": "",
  },
  {
    "Question Text": "What is the worst-case search complexity of Binary Search?",
    "Option A": "O(1)",
    "Option B": "O(n)",
    "Option C": "O(log n)",
    "Option D": "O(n^2)",
    "Correct Option": "C",
    "Timer (seconds)": 45,
    "Image URL": "",
  },
  {
    "Question Text": "In JavaScript, arrays are zero-indexed.",
    "Option A": "True",
    "Option B": "False",
    "Option C": "",
    "Option D": "",
    "Correct Option": "A",
    "Timer (seconds)": 20,
    "Image URL": "",
  },
  {
    "Question Text": "Which HTTP status code signifies that a resource was successfully created?",
    "Option A": "200 OK",
    "Option B": "201 Created",
    "Option C": "400 Bad Request",
    "Option D": "404 Not Found",
    "Correct Option": "B",
    "Timer (seconds)": 30,
    "Image URL": "",
  },
];

export function questionTemplate(tags = []) {
  const names = tags.map(tag => tag.name);
  const first = names.includes("dsa") ? "dsa" : names[0];
  const second = names.find(name => name !== first && name === "web-development")
    ?? names.find(name => name !== first);
  const examples = [first, [first, second].filter(Boolean).join(","), second, ""];
  const rows = SAMPLE_TEMPLATE_ROWS.map((row, index) => ({ ...row, Tags: examples[index] ?? "" }));
  const worksheet = XLSX.utils.json_to_sheet(rows, {
    header: [
      "Question Text",
      "Option A",
      "Option B",
      "Option C",
      "Option D",
      "Correct Option",
      "Timer (seconds)",
      "Tags",
      "Image URL",
    ],
  });

  worksheet["!cols"] = [
    { wch: 48 }, // Question Text
    { wch: 20 }, // Option A
    { wch: 20 }, // Option B
    { wch: 20 }, // Option C
    { wch: 20 }, // Option D
    { wch: 16 }, // Correct Option
    { wch: 16 }, // Timer (seconds)
    { wch: 42 }, // Tags
    { wch: 30 }, // Image URL
  ];

  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, worksheet, "Questions Template");

  const guide = XLSX.utils.aoa_to_sheet([
    ["Tags column", "How to enter tags"],
    ["Format", "Use existing tags with lowercase letters, digits and single hyphens between words. Maximum 60 characters per tag."],
    ["One tag", "web-development"],
    ["Multiple tags", "dsa,web-development"],
    ["No tags", "Leave the cell blank."],
    ["Per question", "Enter tags separately for each question. Repeated names in the same cell count once."],
    ["Examples", "Replace the sample rows on the first sheet. Use names from the list below."],
    [],
    ["Available tags"],
    ...names.map(name => [name]),
  ]);
  guide["!cols"] = [{ wch: 22 }, { wch: 114 }];
  XLSX.utils.book_append_sheet(workbook, guide, "Tag guide");
  return workbook;
}
