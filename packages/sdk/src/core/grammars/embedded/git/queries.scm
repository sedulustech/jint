; git: extraction patterns over treesitter-git (the grammar in this org, built from source). A commit
; message is the text git hands a commit-msg hook, and it holds four parts a rule judges: the
; subject line, the body lines, the trailers, and git's own template comments.
;
; Each capture belongs to this grammar, so a rule addresses it by the qualified address (target
; "git:subject"), never a shared capture: a subject line is not a function.
;
; The grammar states no filename extension, so this grammar answers to `--language git` alone; a
; commit message arrives as .git/COMMIT_EDITMSG, which no path announces.

((subject) @subject
  (#set! "capture.subject.definition" "true")
  (#set! "capture.subject.ownsComments" "false"))

((message_line) @message_line
  (#set! "capture.message_line.definition" "true")
  (#set! "capture.message_line.ownsComments" "false"))

((trailer) @trailer
  (#set! "capture.trailer.definition" "true")
  (#set! "capture.trailer.ownsComments" "false"))

; A comment is a comment: no definition directive, so the element lands in the comment list once and
; a rule targeting comments sees it exactly once.
((comment) @comment)
