/**
 * Holt's built-in templates, used until the owner sets their own. The layout is Holt's own
 * work: one column of real text, which application systems can read. The people, companies,
 * numbers and links are invented, so none of the content may end up in a draft:
 * `../sample-text.ts` looks for it. Keep the layout free of anything that says something about a person, and
 * keep the sentences unlike what an applicant would write.
 */
import type { ApplierPart } from "@holt/shared";

const SHARED_LAYOUT = String.raw`\usepackage[T1]{fontenc}
\usepackage[utf8]{inputenc}
\usepackage[english]{babel}
\usepackage[hidelinks]{hyperref}

% Keeps the text of the PDF readable for application systems.
\input{glyphtounicode}
\pdfgentounicode=1

\pagestyle{empty}
\setlength{\parindent}{0pt}
`;

const RESUME_LAYOUT = String.raw`% Holt's built-in resume. Everything above \begin{document} is the layout.
\documentclass[letterpaper,10pt]{article}
\usepackage[margin=0.7in]{geometry}
\usepackage{titlesec}
\usepackage{enumitem}
\usepackage{tabularx}
${SHARED_LAYOUT}\raggedbottom
\raggedright

\titleformat{\section}{\large\bfseries}{}{0em}{}[{\titlerule[0.6pt]}]
\titlespacing*{\section}{0pt}{9pt}{5pt}
\setlist[itemize]{leftmargin=0.18in,topsep=1pt,itemsep=1pt,parsep=0pt,after=\vspace{4pt}}

% \cvHeader{name}{phone, mail and links, with $|$ between them}
\newcommand{\cvHeader}[2]{%
  \begin{center}{\fontsize{22}{26}\selectfont\bfseries #1}\par\vspace{4pt}#2\end{center}}

% \cvEntry{role or degree}{dates}{company or school}{place}
\newcommand{\cvEntry}[4]{%
  \begin{tabularx}{\linewidth}{@{}Xr@{}}
    \textbf{#1} & #2 \\
    \textit{#3} & \textit{#4}
  \end{tabularx}\par}

% \cvProject{name, which may be a link}{tools}{dates}
\newcommand{\cvProject}[3]{%
  \begin{tabularx}{\linewidth}{@{}Xr@{}}
    \textbf{#1} $|$ \textit{#2} & #3
  \end{tabularx}\par}

% \cvSkill{group}{skills}
\newcommand{\cvSkill}[2]{\textbf{#1:} #2\par}

`;

const RESUME_CONTENT = String.raw`\cvHeader{Juniper Marlowe}{555-0142 $|$
  \href{mailto:juniper@example.com}{juniper@example.com} $|$
  \href{https://code.example.com/junipermarlowe}{code.example.com/junipermarlowe}}

\section{Education}
\cvEntry{Bachelor of Science in Tidal Computing}{Sep 2023 -- May 2027}
  {Fernhollow Institute of Technology}{Fernhollow, OR}

\section{Experience}
\cvEntry{Balloon Software Intern}{Jun 2026 -- Aug 2026}
  {Pellwick Weather Works}{Pellwick, OR}
\begin{itemize}
  \item Rebuilt the queue that schedules 40 weather balloons, and cut missed launches by 35\%.
  \item Wrote the replay tool the team uses to test a launch day against recorded wind data.
  \item Traced 1 in 900 lost balloon readings to two C++ services racing for one buffer.
\end{itemize}

\cvEntry{Undergraduate Research Assistant}{Sep 2025 -- May 2026}
  {Fernhollow Tidal Robotics Lab}{Fernhollow, OR}
\begin{itemize}
  \item Built a Python pipeline that labels 12,000 sonar images a night on one shared GPU.
  \item Measured four path planners on a tidal rover and put the sonar data set online.
\end{itemize}

\section{Projects}
\cvProject{\href{https://code.example.com/junipermarlowe/tidewatch}{Tidewatch}}{Rust, SQLite, React}{2026}
\begin{itemize}
  \item Predicts harbor water levels from three public gauges and warns 25 boat owners by text.
  \item Runs on a \$15 board with less than 30 MB of memory, and has been up for 200 days.
\end{itemize}
\cvProject{Mothlight}{Go, WebAssembly}{2025}
\begin{itemize}
  \item A reading app for low light that renders a 600-page book in under half a second.
\end{itemize}

\section{Skills}
\cvSkill{Languages}{C++, Python, Rust, Go, TypeScript, SQL}
\cvSkill{Tools}{Linux, Git, Docker, PostgreSQL, React, PyTorch}`;

const LETTER_LAYOUT = String.raw`% Holt's built-in cover letter. Everything above \begin{document} is the layout.
\documentclass[letterpaper,11pt]{article}
\usepackage[margin=1in]{geometry}
${SHARED_LAYOUT}\setlength{\parskip}{9pt}
\linespread{1.1}
\raggedright

% \letterHead{name}{phone, mail and links, with $|$ between them}
\newcommand{\letterHead}[2]{%
  {\fontsize{20}{24}\selectfont\bfseries #1}\par #2\par\vspace{10pt}}

% \letterTo{company}{job title}
\newcommand{\letterTo}[2]{\textbf{#1}\\ Application for #2\par}

`;

const LETTER_CONTENT = String.raw`\letterHead{Juniper Marlowe}{555-0142 $|$ \href{mailto:juniper@example.com}{juniper@example.com}}
\letterTo{Saltmarsh Signals}{Junior Buoy Engineer}

Dear hiring team,

Keeping small devices alive where nobody can reach them is the work I like most. Last year I
built Tidewatch, which predicts harbor water levels on a \$15 board. It has been up for 200 days,
and 25 boat owners rely on its warnings.

At Pellwick Weather Works I rebuilt the queue that schedules 40 weather balloons, and missed
launches fell by 35\%. The proof was harder than the queue: my replay tool runs a whole launch day
against recorded wind, so nobody had to take the change on faith.

Your buoys deserve the same habit. My degree in Tidal Computing ends in May 2027, and I could be
on the dock in June.

Sincerely,

Juniper Marlowe`;

const build = (layout: string, content: string): string =>
  `${layout}\\begin{document}\n\n${content}\n\n\\end{document}\n`;

export const BUILT_IN_TEMPLATES: Readonly<Record<ApplierPart, string>> = {
  resume: build(RESUME_LAYOUT, RESUME_CONTENT),
  cover_letter: build(LETTER_LAYOUT, LETTER_CONTENT),
};
