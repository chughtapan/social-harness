(norm server-offers
  :description "The client asks the server for a meeting about a topic. The server proposes candidate times; before confirmation the server may replace an offer and the client may revise which offered times are suitable. The client returns every offered option it can attend, or rejects all options. The server confirms one currently accepted time. Either may cancel the negotiation without giving a reason. To cancel a confirmed meeting, use the cancel-meeting norm. To move one, use the reschedule-meeting norm.")

(message request
  :sender client
  (field topic :type string :min-length 1
    :description "The meeting subject. Its duration, a broad timeframe such as next week and dates that belong to the subject are allowed; availability and proposed meeting times are not.")
  (effect
    (start-instance)
    (set negotiating)))

(message propose
  :sender server
  (field options :type list :min-items 1 :max-items 3 :format date-time)
  (field length :type string :format duration)
  (precondition negotiating)
  (effect
    (clear accepted)
    (set offered ?options)))

(message accept-proposal
  :sender client
  (field available :type list :min-items 1 :max-items 3 :format date-time)
  (precondition (subset ?available offered))
  (effect
    (set accepted ?available)))

(message reject-proposal
  :sender client
  (precondition offered)
  (effect
    (clear accepted)))

(message confirm
  :sender server
  (field slot :type string :format date-time)
  (precondition (member ?slot accepted))
  (effect
    (end-instance)))

(message cancel
  :sender either
  (effect
    (end-instance)))
