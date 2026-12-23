/**
 * Made-up documents that show a template and serve as test data. The layout is Holt's own work.
 * It needs the same packages as the well-known resume template by Jake Gutierrez, and copies
 * nothing from it. People, companies and links are invented.
 */

const RESUME_LAYOUT = String.raw`% Sample resume layout for Holt. Everything above \begin{document} is the layout:
% a model may not change it, and may use the commands it defines.
\RequirePackage{fix-cm}
\documentclass[letterpaper,11pt]{article}

\usepackage{latexsym}
\usepackage[empty]{fullpage}
\usepackage{titlesec}
\usepackage{marvosym}
\usepackage[usenames,dvipsnames]{color}
\usepackage{verbatim}
\usepackage{enumitem}
\usepackage[hidelinks]{hyperref}
\usepackage{fancyhdr}
\usepackage[english]{babel}
\usepackage{tabularx}

% Keeps the text of the PDF readable for application systems.
\input{glyphtounicode}
\pdfgentounicode=1

\pagestyle{fancy}
\fancyhf{}
\renewcommand{\headrulewidth}{0pt}
\setlength{\footskip}{5pt}
\addtolength{\oddsidemargin}{-0.45in}
\addtolength{\evensidemargin}{-0.45in}
\addtolength{\textwidth}{0.9in}
\addtolength{\topmargin}{-0.45in}
\addtolength{\textheight}{0.9in}
\setlength{\parindent}{0pt}
\raggedbottom
\raggedright

\titleformat{\section}{\color{MidnightBlue}\bfseries\large}{}{0em}{}[{\titlerule[0.6pt]}]
\titlespacing*{\section}{0pt}{9pt}{5pt}

% Text sizes.
\newcommand{\namesize}{\fontsize{24}{28}\selectfont}
\newcommand{\bodysize}{\fontsize{10.3}{12.6}\selectfont}

% Addresses, kept in one place.
\newcommand{\linkCode}{https://code.example.com/junipermarlowe}
\newcommand{\linkTidewatch}{https://code.example.com/junipermarlowe/tidewatch}
\newcommand{\linkLantern}{https://code.example.com/junipermarlowe/lantern}

% \cvEntry{role}{dates}{organisation}{place}
\newcommand{\cvEntry}[4]{%
  \begin{tabularx}{\linewidth}{@{}Xr@{}}
    \textbf{#1} & #2 \\
    \textit{#3} & \textit{#4}
  \end{tabularx}\par}

% \cvEntryLink{role}{dates}{organisation}{place}{address}
\newcommand{\cvEntryLink}[5]{%
  \begin{tabularx}{\linewidth}{@{}Xr@{}}
    \textbf{#1} & #2 \\
    \href{#5}{\textit{#3}} & \textit{#4}
  \end{tabularx}\par}

% \cvProject{name}{tools}{dates}{address}{text of the link}
\newcommand{\cvProject}[5]{%
  \begin{tabularx}{\linewidth}{@{}Xr@{}}
    \textbf{#1} $|$ \emph{#2} $|$ \href{#4}{\underline{#5}} & #3
  \end{tabularx}\par}

\newcommand{\cvItemsStart}{\begin{itemize}[leftmargin=0.18in,topsep=1pt,itemsep=1pt,parsep=0pt]}
\newcommand{\cvItemsEnd}{\end{itemize}\vspace{4pt}}
\newcommand{\cvItem}[1]{\item #1}
\newcommand{\cvSkill}[2]{\textbf{#1:} #2\par}

`;

const RESUME_CONTENT = String.raw`\begin{center}
  {\namesize\bfseries Juniper Marlowe} \\ \vspace{3pt}
  555-0142 $|$ \href{mailto:juniper@example.com}{\underline{juniper@example.com}} $|$
  \href{\linkCode}{\underline{code.example.com/junipermarlowe}}
\end{center}
\bodysize

\section{Education}
\cvEntry{Fernhollow Institute of Technology}{Sep 2023 -- May 2027}
  {B.S.\ in Computer Science, GPA 3.8}{Fernhollow, OR}

\section{Experience}
\cvEntryLink{Software Engineering Intern}{Jun 2026 -- Aug 2026}
  {Brindle Comet}{Portland, OR}{https://brindlecomet.example.com}
\cvItemsStart
  \cvItem{Rebuilt the queue that schedules 40 weather balloons, and cut missed launches by 35\%.}
  \cvItem{Wrote the replay tool the team uses to test a launch day against recorded wind data.}
  \cvItem{Found and fixed a race between two C++ services that had dropped 1 in 900 readings.}
\cvItemsEnd

\cvEntry{Undergraduate Research Assistant}{Sep 2025 -- May 2026}
  {Fernhollow Tidal Robotics Lab}{Fernhollow, OR}
\cvItemsStart
  \cvItem{Built a Python pipeline that labels 12,000 sonar images a night on one shared GPU.}
  \cvItem{Measured four path planners on the lab's rover and published the data set with the code.}
\cvItemsEnd

\section{Projects}
\cvProject{Tidewatch}{Rust, SQLite, React}{2026}{\linkTidewatch}{Code}
\cvItemsStart
  \cvItem{Predicts harbor water levels from three public gauges and warns 25 boat owners by text.}
  \cvItem{Runs on a \$15 board with less than 30 MB of memory, and has been up for 200 days.}
\cvItemsEnd
\cvProject{Lantern}{Go, WebAssembly}{2025}{\linkLantern}{Code}
\cvItemsStart
  \cvItem{A reading app for low light that renders a 600-page book in under half a second.}
\cvItemsEnd

\section{Skills}
\cvSkill{Languages}{C++, Python, Rust, Go, TypeScript, SQL}
\cvSkill{Tools}{Linux, Git, Docker, PostgreSQL, React, PyTorch}`;

const LETTER_LAYOUT = String.raw`% Sample cover letter layout for Holt.
\RequirePackage{fix-cm}
\documentclass[letterpaper,11pt]{article}

\usepackage[empty]{fullpage}
\usepackage[usenames,dvipsnames]{color}
\usepackage[hidelinks]{hyperref}
\usepackage[english]{babel}

\input{glyphtounicode}
\pdfgentounicode=1

\setlength{\parindent}{0pt}
\setlength{\parskip}{9pt}
\raggedright

\newcommand{\bodysize}{\fontsize{11}{15}\selectfont}

% \letterHead{name}{phone}{email}
\newcommand{\letterHead}[3]{%
  {\color{MidnightBlue}\fontsize{20}{24}\selectfont\bfseries #1}\par
  #2 $|$ \href{mailto:#3}{#3}\par\vspace{12pt}}

% \letterTo{date}{company}{role}
\newcommand{\letterTo}[3]{#1\par #2\\ Application for #3\par}

`;

const LETTER_CONTENT = String.raw`\letterHead{Juniper Marlowe}{555-0142}{juniper@example.com}
\bodysize
\letterTo{12 January 2027}{Saltmarsh Signals}{Junior Systems Engineer}

Dear hiring team,

Your posting asks for someone who can keep small devices running where nobody can reach them.
That is what I like most. Last year I built Tidewatch, which predicts harbor water levels on a
\$15 board. It has been up for 200 days, and 25 boat owners rely on its warnings.

At Brindle Comet I rebuilt the queue that schedules 40 weather balloons. Missed launches fell by
35\%. The hard part was not the queue but the proof: I wrote a replay tool so that the team could
test a launch day against recorded wind before trusting the change.

I would like to bring that habit to your buoys. I finish my degree in May 2027 and can start in
June.

Sincerely,

Juniper Marlowe`;

const build = (layout: string, content: string): string =>
  `${layout}\\begin{document}\n\n${content}\n\n\\end{document}\n`;

export const SAMPLE_RESUME = build(RESUME_LAYOUT, RESUME_CONTENT);
export const SAMPLE_COVER_LETTER = build(LETTER_LAYOUT, LETTER_CONTENT);
