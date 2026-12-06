# Judgments are derived by written rules, never recorded

The Rally Log holds only Observed and Inferred facts. Judgments such as drop success, unforced errors, popups and Rally Phase are Derived by written rules in Event Processing. Hand-tagged judgments drift between people and over time, and a model can't be benchmarked against a moving target; a rule can be changed and re-run over every Match ever annotated. The one judgment kept in the Rally Log is Shot Class, because a Shot has to be classed somehow before any rule can run.

## Considered Options

- Tagging "unforced error" and "shot success" by hand, as most stat sheets do: rejected for the reasons above.

## Amendment: False positive flags on annotation rule checks (#278)

Annotate and Review still compute rule checks live. A check never blocks a save, Mark Done, or navigation. An operator can flag a result as a false positive and add an optional one-line note. The Rally Log stores the flag under the Match by Game, Rally, Shot number if applicable, and check code. The flag also records the checked inputs, so changing an input clears it. Event Processing continues to derive judgments from the recorded facts.
